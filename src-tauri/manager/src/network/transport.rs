use super::deadline::{Deadline, POLL};
use super::http::{invalid, read_head, Framing, CONNECT_HEADER_LIMIT};
use super::target::{Origin, PinnedOrigin};
use super::{subscription_fault, PingTarget};
use crate::model::Api;
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use std::io::{self, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::sync::{Arc, LazyLock};

const HTTP_1_1: &[u8] = b"http/1.1";

static CLIENT_CONFIG: LazyLock<Result<Arc<ClientConfig>, rustls::Error>> = LazyLock::new(|| {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_root_certificates(RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        })
        .with_no_client_auth();
    config.alpn_protocols = vec![HTTP_1_1.to_vec()];
    config.resumption = rustls::client::Resumption::disabled();
    Ok(Arc::new(config))
});

#[derive(Clone, Copy)]
pub(super) enum Proxy {
    Http(u16),
    Socks5(u16),
}

impl Proxy {
    pub(super) fn parse(requested: Option<(&str, u16)>) -> Api<Option<Self>> {
        match requested {
            None => Ok(None),
            Some(("http", port)) if port > 0 => Ok(Some(Self::Http(port))),
            Some(("socks5", port)) if port > 0 => Ok(Some(Self::Socks5(port))),
            _ => Err(subscription_fault("SUBSCRIPTION_PROXY")),
        }
    }
}

pub(super) fn open(
    pinned: &PinnedOrigin,
    proxy: Option<Proxy>,
    deadline: &Deadline,
) -> io::Result<StreamOwned<ClientConnection, Socket>> {
    let endpoint = match proxy {
        Some(Proxy::Http(port) | Proxy::Socks5(port)) => loopback(port),
        None => pinned.address,
    };
    let mut stream = Socket::connect(endpoint, deadline)?;
    match proxy {
        Some(Proxy::Http(_)) => http_connect(&mut stream, &pinned.address.to_string(), false)?,
        Some(Proxy::Socks5(_)) => {
            socks_connect(&mut stream, pinned.address, Socket::without_pending)?
        }
        None => {}
    }
    if proxy.is_some() {
        stream.without_pending()?;
    }
    secure(stream, &pinned.origin, deadline)
}

pub(super) fn open_ping(
    target: &PingTarget,
    port: u16,
    deadline: &Deadline,
) -> io::Result<StreamOwned<ClientConnection, Socket>> {
    let mut stream = Socket::connect(loopback(port), deadline)?;
    http_connect(&mut stream, &target.authority, true)?;
    stream.without_pending()?;
    secure(stream, &target.origin, deadline)
}

fn loopback(port: u16) -> SocketAddr {
    SocketAddr::new(Ipv4Addr::LOCALHOST.into(), port)
}

pub(super) fn secure<S: Read + Write>(
    mut stream: S,
    origin: &Origin,
    deadline: &Deadline,
) -> io::Result<StreamOwned<ClientConnection, S>> {
    let config = CLIENT_CONFIG.as_ref().map_err(|_| invalid())?;
    let server_name = match origin.literal {
        Some(ip) => ServerName::IpAddress(ip.into()),
        None => ServerName::try_from(origin.hostname.clone()).map_err(|_| invalid())?,
    };
    let mut connection =
        ClientConnection::new(Arc::clone(config), server_name).map_err(|_| invalid())?;
    deadline.check()?;
    // Rustls verifies with the bundled roots and uses only the supplied stream.
    // complete_io also flushes the client's final handshake messages.
    connection.complete_io(&mut stream)?;
    deadline.check()?;
    if connection.is_handshaking()
        || connection.wants_write()
        || connection
            .alpn_protocol()
            .is_some_and(|protocol| protocol != HTTP_1_1)
    {
        return Err(invalid());
    }
    Ok(StreamOwned::new(connection, stream))
}

pub(super) fn request(stream: &mut impl Write, origin: &Origin, ping: bool) -> io::Result<()> {
    let headers = if ping {
        ""
    } else {
        "User-Agent: mihomo/1.19.35\r\nAccept-Encoding: gzip, deflate, br, identity\r\n"
    };
    write!(
        stream,
        "GET {} HTTP/1.1\r\nHost: {}\r\n{headers}Connection: close\r\n\r\n",
        origin.path, origin.host
    )?;
    stream.flush()
}

pub(super) fn http_connect(
    stream: &mut (impl Read + Write),
    destination: &str,
    ping: bool,
) -> io::Result<()> {
    write!(
        stream,
        "CONNECT {destination} HTTP/1.1\r\nHost: {destination}\r\nConnection: keep-alive\r\n\r\n"
    )?;
    stream.flush()?;
    let mut response = BufReader::new(stream);
    let head = read_head(&mut response, CONNECT_HEADER_LIMIT)?;
    let accepted = if ping {
        head.status == 200
    } else {
        (200..300).contains(&head.status)
    };
    if !accepted
        || !response.buffer().is_empty()
        || !matches!(head.framing, Framing::Unframed | Framing::Length(0))
    {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn socks_connect<S: Read + Write>(
    stream: &mut S,
    destination: SocketAddr,
    without_pending: impl FnOnce(&mut S) -> io::Result<()>,
) -> io::Result<()> {
    stream.write_all(&[5, 1, 0])?;
    stream.flush()?;
    let mut method = [0; 2];
    stream.read_exact(&mut method)?;
    if method != [5, 0] {
        return Err(invalid());
    }
    without_pending(stream)?;
    let mut command = vec![5, 1, 0];
    match destination.ip() {
        IpAddr::V4(ip) => {
            command.push(1);
            command.extend_from_slice(&ip.octets());
        }
        IpAddr::V6(ip) => {
            command.push(4);
            command.extend_from_slice(&ip.octets());
        }
    }
    command.extend_from_slice(&destination.port().to_be_bytes());
    stream.write_all(&command)?;
    stream.flush()?;
    let mut reply = [0; 4];
    stream.read_exact(&mut reply)?;
    let address_length = match reply {
        [5, 0, 0, 1] => 4,
        [5, 0, 0, 4] => 16,
        [5, 0, 0, 3] => {
            let mut length = [0];
            stream.read_exact(&mut length)?;
            if length[0] == 0 {
                return Err(invalid());
            }
            usize::from(length[0])
        }
        _ => return Err(invalid()),
    };
    // Bound address/port are metadata and cannot select another endpoint.
    stream.read_exact(&mut [0; 257][..address_length + 2])
}

pub(super) struct Socket {
    socket: TcpStream,
    deadline: Deadline,
}

impl Socket {
    fn connect(endpoint: SocketAddr, deadline: &Deadline) -> io::Result<Self> {
        let socket = TcpStream::connect_timeout(&endpoint, deadline.remaining()?)?;
        Ok(Self {
            socket,
            deadline: deadline.clone(),
        })
    }

    fn without_pending(&mut self) -> io::Result<()> {
        self.deadline.check()?;
        self.socket.set_nonblocking(true)?;
        let pending = self.socket.peek(&mut [0]);
        self.socket.set_nonblocking(false)?;
        match pending {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(()),
            _ => Err(invalid()),
        }
    }

    fn io<T>(
        &mut self,
        mut action: impl FnMut(&mut TcpStream, std::time::Duration) -> io::Result<T>,
    ) -> io::Result<T> {
        loop {
            let wait = self
                .deadline
                .remaining()?
                .min(POLL)
                .max(std::time::Duration::from_millis(1));
            match action(&mut self.socket, wait) {
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut
                            | io::ErrorKind::WouldBlock
                            | io::ErrorKind::Interrupted
                    ) => {}
                result => return result,
            }
        }
    }
}

impl Read for Socket {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.io(|socket, wait| {
            socket.set_read_timeout(Some(wait))?;
            socket.read(bytes)
        })
    }
}

impl Write for Socket {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.io(|socket, wait| {
            socket.set_write_timeout(Some(wait))?;
            socket.write(bytes)
        })
    }

    fn flush(&mut self) -> io::Result<()> {
        self.deadline.check()?;
        self.socket.flush()
    }
}
