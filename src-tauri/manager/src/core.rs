//! The Windows core host accepts only a canonical, explicitly trusted image.
use std::path::Path;

use crate::model::{Cancel, TrustedCore};

#[cfg(windows)]
mod image;
#[cfg(windows)]
mod ports;
#[cfg(windows)]
mod process;

#[cfg(windows)]
use std::collections::HashSet;
#[cfg(windows)]
use std::time::{Duration, Instant};

#[cfg(windows)]
pub use process::Owned;

pub(crate) struct StartFailure<O = Owned> {
    pub(crate) issue: &'static str,
    pub(crate) owner: Option<Box<O>>,
}

impl<O> From<&'static str> for StartFailure<O> {
    fn from(issue: &'static str) -> Self {
        Self { issue, owner: None }
    }
}

#[cfg(windows)]
fn stop_after_startup(mut owner: Owned) -> Result<(), StartFailure> {
    owner.stop().map_err(|issue| StartFailure {
        issue,
        owner: Some(Box::new(owner)),
    })
}

#[cfg(windows)]
const STARTUP: Duration = Duration::from_secs(20);

#[cfg(windows)]
struct Deadline<'a> {
    cancel: &'a Cancel,
    expires: Instant,
}

#[cfg(windows)]
impl<'a> Deadline<'a> {
    fn new(cancel: &'a Cancel, budget: Duration) -> Self {
        Self {
            cancel,
            expires: Instant::now() + budget,
        }
    }

    fn check(&self, issue: &'static str) -> Result<(), &'static str> {
        if self.cancel.cancelled() {
            return Err("launchFailed");
        }
        if Instant::now() >= self.expires {
            return Err(issue);
        }
        Ok(())
    }

    fn pause(&self, issue: &'static str) -> Result<(), &'static str> {
        self.check(issue)?;
        std::thread::sleep(
            Duration::from_millis(25).min(self.expires.saturating_duration_since(Instant::now())),
        );
        self.check(issue)
    }
}

#[cfg(windows)]
pub fn pin(path: &Path) -> Result<TrustedCore, &'static str> {
    let cancel = Cancel::default();
    let deadline = Deadline::new(&cancel, Duration::from_secs(8));
    let locked = image::Image::open(path).map_err(|_| "invalidCore")?;
    let sha256 = locked.digest(&deadline, "invalidCore")?;
    Ok(TrustedCore {
        path: locked.path,
        sha256,
    })
}

#[cfg(windows)]
fn reopen(core: &TrustedCore, deadline: &Deadline<'_>) -> Result<image::Image, &'static str> {
    if core.sha256.len() != 64
        || !core
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        return Err("coreChanged");
    }
    let image = image::Image::open(Path::new(&core.path)).map_err(|_| "coreChanged")?;
    if image.path != core.path || image.digest(deadline, "coreChanged")? != core.sha256 {
        return Err("coreChanged");
    }
    Ok(image)
}

pub fn launch(
    core: &TrustedCore,
    home: &Path,
    config: &str,
    ports: &[u16],
    cancel: &Cancel,
) -> Result<Owned, &'static str> {
    launch_retaining(core, home, config, ports, cancel).map_err(|failure| failure.issue)
}

#[cfg(windows)]
pub(crate) fn launch_retaining(
    core: &TrustedCore,
    home: &Path,
    config: &str,
    ports: &[u16],
    cancel: &Cancel,
) -> Result<Owned, StartFailure> {
    let deadline = Deadline::new(cancel, STARTUP);
    deadline.check("launchFailed")?;
    if config.is_empty() || ports.is_empty() || ports.len() > 512 || ports.contains(&0) {
        return Err("launchFailed".into());
    }
    let requested: HashSet<u16> = ports.iter().copied().collect();
    if requested.len() != ports.len() {
        return Err("launchFailed".into());
    }
    let image = reopen(core, &deadline)?;
    ports::preflight(ports, &requested, &deadline)?;
    let child = process::start(&image, home, config, false, &deadline)?;
    let result = (|| loop {
        deadline.check("verifyFailed")?;
        if !child.owner.running()? {
            return Err("verifyFailed");
        }
        if ports::observe(&requested, Some(child.owner.pid()), &deadline)? == requested.len() {
            deadline.check("verifyFailed")?;
            if !child.owner.running()? {
                return Err("verifyFailed");
            }
            return Ok(());
        }
        deadline.pause("verifyFailed")?;
    })();
    match result {
        Ok(()) => Ok(child.owner),
        Err(issue) => {
            stop_after_startup(child.owner)?;
            Err(issue.into())
        }
    }
}

pub fn check(
    core: &TrustedCore,
    home: &Path,
    config: &str,
    cancel: &Cancel,
) -> Result<(), &'static str> {
    check_retaining(core, home, config, cancel).map_err(|failure| failure.issue)
}

#[cfg(windows)]
pub(crate) fn check_retaining(
    core: &TrustedCore,
    home: &Path,
    config: &str,
    cancel: &Cancel,
) -> Result<(), StartFailure> {
    let deadline = Deadline::new(cancel, STARTUP);
    deadline.check("launchFailed")?;
    if config.is_empty() {
        return Err("launchFailed".into());
    }
    let image = reopen(core, &deadline)?;
    let mut child = process::start(&image, home, config, true, &deadline)?;
    let result = child.check(&deadline);
    stop_after_startup(child.owner)?;
    deadline.check("launchFailed")?;
    result.map_err(Into::into)
}

#[cfg(not(windows))]
pub struct Owned;

#[cfg(not(windows))]
impl Owned {
    pub fn alive(&self) -> bool {
        false
    }

    pub fn stop(&mut self) -> Result<(), &'static str> {
        Ok(())
    }
}

#[cfg(not(windows))]
pub fn pin(_path: &Path) -> Result<TrustedCore, &'static str> {
    Err("invalidCore")
}

#[cfg(not(windows))]
pub(crate) fn launch_retaining(
    _core: &TrustedCore,
    _home: &Path,
    _config: &str,
    _ports: &[u16],
    _cancel: &Cancel,
) -> Result<Owned, StartFailure> {
    Err("launchFailed".into())
}

#[cfg(not(windows))]
pub(crate) fn check_retaining(
    _core: &TrustedCore,
    _home: &Path,
    _config: &str,
    _cancel: &Cancel,
) -> Result<(), StartFailure> {
    Err("launchFailed".into())
}
