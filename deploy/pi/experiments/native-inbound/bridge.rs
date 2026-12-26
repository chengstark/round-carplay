use std::future::Future;
use std::time::Duration;

use bluer::rfcomm::{Profile, ProfileHandle, Role, Stream};
use bluer::{Address, Device, Session, Uuid};
use futures::StreamExt;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::{log, open_adapter, require_powered};

const IAP2: Uuid = Uuid::from_u128(0x00000000_deca_fade_deca_deafdecacafe);
const ACCESSORY_IAP2: Uuid = Uuid::from_u128(0x00000000_deca_fade_deca_deafdecacaff);
const CARPLAY_ACCESSORY: Uuid = Uuid::from_u128(0xec884348_cd41_40a2_9727_575d50bf1fd3);
const RETRY_POLL: Duration = Duration::from_millis(250);

// Most attempts cover one ~5s BR/EDR page. Give every third attempt a
// longer window and vary the quiet intervals for phone-initiated connections.
fn retry_timing(completed: u32) -> (Duration, Duration) {
    let (timeout, pause) = match completed % 3 {
        0 => (8, 2),
        1 => (8, 3),
        _ => (15, 5),
    };
    (Duration::from_secs(timeout), Duration::from_secs(pause))
}

fn take_retry_request() -> bool {
    std::env::var_os("PLAYPORT_RETRY_FILE")
        .is_some_and(|path| std::fs::remove_file(path).is_ok())
}

// Check before sleeping too: a request queued during ConnectProfile must
// skip the next pause without cancelling the outstanding Bluetooth call.
async fn retry_requested_during(pause: Duration, requested: impl Fn() -> bool) -> bool {
    let deadline = tokio::time::Instant::now() + pause;
    loop {
        if requested() {
            return true;
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return false;
        }
        tokio::time::sleep(remaining.min(RETRY_POLL)).await;
    }
}

fn accessory_record(service: Uuid, channel: u16, name: &str) -> String {
    format!(r#"<?xml version="1.0" encoding="UTF-8" ?>
<record>
  <attribute id="0x0001"><sequence><uuid value="{service}" /></sequence></attribute>
  <attribute id="0x0002"><uint32 value="0x00000000" /></attribute>
  <attribute id="0x0004"><sequence>
    <sequence><uuid value="0x0100" /></sequence>
    <sequence><uuid value="0x0003" /><uint8 value="{channel}" /></sequence>
  </sequence></attribute>
  <attribute id="0x0005"><sequence><uuid value="0x1002" /></sequence></attribute>
  <attribute id="0x0006"><sequence>
    <uint16 value="0x656e" /><uint16 value="0x006a" /><uint16 value="0x0100" />
    <uint16 value="0x6672" /><uint16 value="0x006a" /><uint16 value="0x0110" />
    <uint16 value="0x6465" /><uint16 value="0x006a" /><uint16 value="0x0120" />
    <uint16 value="0x6a61" /><uint16 value="0x006a" /><uint16 value="0x0130" />
  </sequence></attribute>
  <attribute id="0x0008"><uint8 value="0xff" /></attribute>
  <attribute id="0x0009"><sequence><sequence><uuid value="0x1101" /><uint16 value="0x0100" /></sequence></sequence></attribute>
  <attribute id="0x0100"><text value="{name}" /></attribute>
</record>"#)
}

fn outbound_held() -> bool {
    std::env::var_os("PLAYPORT_OUTBOUND_HOLD_FILE")
        .map(|path| std::path::Path::new(&path).exists())
        .unwrap_or(false)
}

#[derive(Debug, PartialEq)]
pub enum DrainEnd<T> {
    Opened(T),
    StdinClosed,
}

#[derive(Debug, PartialEq)]
pub enum PumpEnd {
    StdinClosed,
    RfcommClosed,
}

// The server's writes block its only link worker with no timeout, so stdin must keep draining until the channel
// opens. The bytes can be dropped: they are only link markers, which the server resends each second.
pub async fn drain_until<I: AsyncRead + Unpin, T>(
    stdin: &mut I,
    open: impl Future<Output = T>,
) -> DrainEnd<T> {
    let mut open = std::pin::pin!(open);
    let mut buf = [0u8; 4096];
    loop {
        tokio::select! {
            opened = &mut open => return DrainEnd::Opened(opened),
            read = stdin.read(&mut buf) => match read {
                Ok(0) | Err(_) => return DrainEnd::StdinClosed,
                Ok(_) => {}
            },
        }
    }
}

pub async fn pump<I, O, R>(mut stdin: I, mut stdout: O, rfcomm: R) -> Result<PumpEnd, String>
where
    I: AsyncRead + Unpin,
    O: AsyncWrite + Unpin,
    R: AsyncRead + AsyncWrite + Unpin,
{
    let (mut rfcomm_read, mut rfcomm_write) = tokio::io::split(rfcomm);

    let to_rfcomm = async {
        let mut buf = [0u8; 4096];
        loop {
            let n = stdin.read(&mut buf).await.map_err(|e| format!("stdin read failed: {e}"))?;
            if n == 0 {
                return Ok(PumpEnd::StdinClosed);
            }
            rfcomm_write
                .write_all(&buf[..n])
                .await
                .map_err(|e| format!("RFCOMM write failed: {e}"))?;
            rfcomm_write.flush().await.map_err(|e| format!("RFCOMM write failed: {e}"))?;
        }
    };
    let to_stdout = async {
        let mut buf = [0u8; 4096];
        loop {
            let n = rfcomm_read.read(&mut buf).await.map_err(|e| format!("RFCOMM read failed: {e}"))?;
            if n == 0 {
                return Ok(PumpEnd::RfcommClosed);
            }
            stdout.write_all(&buf[..n]).await.map_err(|e| format!("stdout write failed: {e}"))?;
            stdout.flush().await.map_err(|e| format!("stdout write failed: {e}"))?;
        }
    };

    tokio::select! {
        end = to_rfcomm => end,
        end = to_stdout => end,
    }
}

async fn accept_phone(handle: &mut ProfileHandle, address: Address) -> Result<Stream, String> {
    while let Some(request) = handle.next().await {
        if request.device() != address {
            log("rejecting iAP2 connection from an unconfigured phone");
            drop(request);
            continue;
        }
        return request.accept().map_err(|e| e.to_string());
    }
    Err("iAP2 profile closed".into())
}

pub fn should_cancel_pending(connected: Option<bool>, enrollment_held: bool) -> bool {
    connected == Some(false) && !enrollment_held
}

// A successful cancellation while definitely disconnected is the only evidence
// we count. Button presses can shorten the pause, never reset the recovery budget.
#[derive(Default)]
struct ClientRecovery {
    stalled: u8,
    used: bool,
}

impl ClientRecovery {
    fn observe(&mut self, cancelled: bool) -> bool {
        self.stalled = if cancelled { self.stalled.saturating_add(1) } else { 0 };
        !self.used && self.stalled >= 3
    }

    fn confirm(&mut self, paired: bool, connected: Option<bool>, held: bool) -> bool {
        let refresh = !self.used && self.stalled >= 3 && paired && should_cancel_pending(connected, held);
        self.stalled = 0;
        self.used |= refresh;
        refresh
    }
}

/// NewConnection is the transport-ready signal. Do not wait for a separate
/// ConnectProfile method reply before delivering an already accepted stream.
/// None requests a client-only refresh. A ready connection always wins.
async fn accept_with_driver<T>(
    driver: impl Future<Output = ()>,
    incoming: impl Future<Output = Result<T, String>>,
) -> Result<Option<T>, String> {
    tokio::pin!(driver, incoming);
    tokio::select! {
        biased;
        opened = &mut incoming => opened.map(Some),
        _ = &mut driver => Ok(None),
    }
}

async fn register_client(session: &Session) -> Result<ProfileHandle, String> {
    let profile = Profile {
        uuid: IAP2,
        role: Some(Role::Client),
        require_authentication: Some(true),
        auto_connect: Some(false),
        ..Default::default()
    };
    session
        .register_profile(profile)
        .await
        .map_err(|e| format!("cannot register the iAP2 profile: {e}"))
}

async fn drive_outbound(device: &Device, recovery: &mut ClientRecovery) {
    let mut completed: u32 = 0;
    let mut pause = Duration::ZERO;
    loop {
        if retry_requested_during(pause, || !outbound_held() && take_retry_request()).await {
            log("saved-phone retry requested; resuming outbound iAP2 now");
            completed = 0;
        }
        if !device.is_paired().await.unwrap_or(false) || outbound_held() {
            recovery.observe(false);
            pause = Duration::from_secs(1);
            continue;
        }
        let (timeout, next_pause) = retry_timing(completed);
        completed = completed.wrapping_add(1);
        log(&format!("outbound iAP2 attempt {completed}, timeout {}s", timeout.as_secs()));
        let attempt = tokio::time::timeout(timeout, device.connect_profile(&IAP2)).await;
        let mut cancelled = false;
        match attempt {
            Ok(Ok(())) => log("outbound iAP2 request completed; awaiting accepted transport"),
            Ok(Err(error)) => log(&format!("outbound iAP2 unavailable: {error}; listeners remain available")),
            Err(_) => {
                let connected = device.is_connected().await.ok();
                let held = outbound_held();
                log(&format!("outbound iAP2 timed out; connected={connected:?} enrollment_held={held}"));
                if should_cancel_pending(connected, held) {
                    // The D-Bus timeout alone leaves BlueZ's pending attempt
                    // alive. Never disconnect a live, unknown or enrolling link.
                    match tokio::time::timeout(Duration::from_secs(3), device.disconnect()).await {
                        Ok(Ok(())) => {
                            cancelled = true;
                            log("cancelled stalled unconnected Bluetooth attempt; retrying");
                        }
                        Ok(Err(error)) => log(&format!("pending Bluetooth cancellation unavailable: {error}")),
                        Err(_) => log("pending Bluetooth cancellation timed out"),
                    }
                }
            }
        }
        if recovery.observe(cancelled) {
            // A phone may have answered, or enrollment may have begun during
            // cancellation. Never refresh on an uncertain BlueZ state.
            let paired = device.is_paired().await.unwrap_or(false);
            let connected = device.is_connected().await.ok();
            if recovery.confirm(paired, connected, outbound_held()) {
                return;
            }
        }
        pause = next_pause;
        log(&format!("listening for inbound iAP2 for {}s before retry", pause.as_secs()));
    }
}

// Dropping a bluer ProfileHandle schedules asynchronous unregistration.
// Keep the two accessory listeners accepting throughout this backoff.
async fn refresh_client(session: &Session) -> Result<ProfileHandle, String> {
    for delay in [500, 1000, 2000] {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        match register_client(session).await {
            Ok(handle) => return Ok(handle),
            Err(error) => log(&format!("outbound profile registration delayed: {error}")),
        }
    }
    Err("could not restore the outbound iAP2 profile".into())
}

async fn connect(
    session: &Session,
    device: &Device,
    address: Address,
) -> Result<(Vec<ProfileHandle>, Stream), String> {
    let mut incoming = session.register_profile(Profile {
        uuid: ACCESSORY_IAP2,
        name: Some("Wireless iAP".into()),
        version: Some(0x0100),
        role: Some(Role::Server),
        channel: Some(3),
        service_record: Some(accessory_record(ACCESSORY_IAP2, 3, "Wireless iAP")),
        require_authentication: Some(true),
        require_authorization: Some(false),
        ..Default::default()
    }).await.map_err(|e| format!("cannot register accessory iAP2 profile: {e}"))?;
    let mut carplay = session.register_profile(Profile {
        uuid: CARPLAY_ACCESSORY,
        name: Some("CarPlay".into()),
        version: Some(0x0100),
        role: Some(Role::Server),
        channel: Some(4),
        service_record: Some(accessory_record(CARPLAY_ACCESSORY, 4, "CarPlay")),
        require_authentication: Some(true),
        require_authorization: Some(false),
        ..Default::default()
    }).await.map_err(|e| format!("cannot register CarPlay accessory profile: {e}"))?;
    log("accessory iAP2 listener registered; waiting for configured phone");
    let mut client = Some(register_client(session).await?);
    let client_stream = async {
        let mut recovery = ClientRecovery::default();
        while let Some(handle) = client.as_mut() {
            if let Some(stream) = accept_with_driver(
                drive_outbound(device, &mut recovery),
                accept_phone(handle, address),
            ).await? {
                return Ok(stream);
            }
            log("three disconnected iAP2 timeouts; refreshing outbound profile once");
            drop(client.take());
            client = Some(refresh_client(session).await?);
            log("outbound iAP2 profile refreshed; retrying saved phone");
        }
        Err("outbound profile missing".to_string())
    };
    let opened = tokio::select! {
        biased;
        opened = accept_phone(&mut incoming, address) => {
            if opened.is_ok() { log("configured phone initiated accessory iAP2 connection"); }
            opened
        }
        opened = accept_phone(&mut carplay, address) => {
            if opened.is_ok() { log("configured phone initiated CarPlay accessory connection"); }
            opened
        }
        opened = client_stream => opened,
    }.map_err(|e| format!("RFCOMM open failed: {e}"))?;
    let mut handles = vec![incoming, carplay];
    handles.extend(client);
    Ok((handles, opened))
}

pub async fn run(address: Address) -> Result<(), String> {
    let (session, adapter) = open_adapter().await?;
    require_powered(&adapter).await?;
    let device = adapter
        .device(address)
        .map_err(|e| format!("cannot look up device {address}: {e}"))?;
    // Old inbound enrollments saved the bond without trusting the configured
    // phone. Restore service authorization without starting a new pairing.
    if device.is_paired().await.unwrap_or(false) && !device.is_trusted().await.unwrap_or(false) {
        device.set_trusted(true).await
            .map_err(|e| format!("cannot authorize the saved phone: {e}"))?;
    }
    log(&format!("RFCOMM channel opening to {address}"));
    // One handle for the whole run: an in-flight blocking read keeps its bytes in the handle, so a second would lose a chunk.
    let mut stdin = tokio::io::stdin();
    // Dropping the profile handle unregisters the profile, which closes the connection.
    let (_handle, stream) = match drain_until(&mut stdin, connect(&session, &device, address)).await {
        DrainEnd::StdinClosed => {
            log("stdin closed");
            return Ok(());
        }
        DrainEnd::Opened(opened) => opened?,
    };
    log("RFCOMM channel open");
    if take_retry_request() {
        log("saved-phone retry satisfied by the open RFCOMM transport");
    }
    if let Some(path) = std::env::var_os("PLAYPORT_OUTBOUND_HOLD_FILE") {
        let _ = std::fs::remove_file(path);
    }

    match pump(stdin, tokio::io::stdout(), stream).await? {
        PumpEnd::RfcommClosed => log("RFCOMM channel closed"),
        PumpEnd::StdinClosed => log("stdin closed"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt, BufWriter};
    use tokio::time::{sleep, timeout};

    const MARKER: [u8; 6] = [0xff, 0x55, 0x02, 0x00, 0xee, 0x10];
    const LIMIT: Duration = Duration::from_secs(1);

    #[test]
    fn retries_vary_the_window_and_leave_time_for_inbound_links() {
        let seconds = |n| {
            let (timeout, pause) = retry_timing(n);
            (timeout.as_secs(), pause.as_secs())
        };
        for n in (0..18).step_by(3) {
            assert_eq!(seconds(n), (8, 2));
            assert_eq!(seconds(n + 1), (8, 3));
            assert_eq!(seconds(n + 2), (15, 5));
        }
    }

    #[tokio::test]
    async fn queued_request_skips_the_pause_and_a_later_request_wakes_it() {
        use std::cell::Cell;
        let pause = Duration::from_secs(5);
        assert!(timeout(LIMIT, retry_requested_during(pause, || true)).await.unwrap());
        let checks = Cell::new(0);
        let wake = retry_requested_during(pause, || {
            checks.set(checks.get() + 1);
            checks.get() == 2
        });
        assert!(timeout(LIMIT, wake).await.unwrap());
        assert!(!retry_requested_during(Duration::ZERO, || false).await);
    }

    #[tokio::test]
    async fn inbound_transport_wins_during_the_retry_pause() {
        let driver = async {
            retry_requested_during(Duration::from_secs(5), || false).await;
        };
        let incoming = async { sleep(Duration::from_millis(20)).await; Ok(11) };
        assert_eq!(timeout(LIMIT, accept_with_driver(driver, incoming)).await.unwrap(), Ok(Some(11)));
    }

    #[test]
    fn cancellation_never_tears_down_live_unknown_or_enrolling_links() {
        assert!(should_cancel_pending(Some(false), false));
        assert!(!should_cancel_pending(Some(true), false));
        assert!(!should_cancel_pending(None, false));
        assert!(!should_cancel_pending(Some(false), true));
    }

    #[test]
    fn refresh_is_once_after_three_consecutive_confirmed_cancellations() {
        let mut recovery = ClientRecovery::default();
        for cancelled in [true, true, false, true, true] {
            assert!(!recovery.observe(cancelled));
        }
        assert!(recovery.observe(true));
        assert!(recovery.confirm(true, Some(false), false));
        for _ in 0..30 {
            assert!(!recovery.observe(true));
        }
        assert!(!recovery.confirm(true, Some(false), false));
    }

    #[test]
    fn refresh_rechecks_the_saved_phone_after_cancellation() {
        for (paired, connected, held) in [
            (false, Some(false), false),
            (true, None, false),
            (true, Some(true), false),
            (true, Some(false), true),
        ] {
            let mut recovery = ClientRecovery::default();
            for _ in 0..3 { recovery.observe(true); }
            assert!(!recovery.confirm(paired, connected, held));
            assert!(!recovery.used);
            assert!(!recovery.observe(true));
        }
    }

    #[tokio::test]
    async fn a_ready_channel_wins_over_simultaneous_refresh() {
        assert_eq!(accept_with_driver(async {}, async { Ok(42) }).await, Ok(Some(42)));
        assert_eq!(accept_with_driver::<u8>(async {}, std::future::pending()).await, Ok(None));
    }

    #[tokio::test]
    async fn accepted_transport_does_not_wait_for_connect_method_reply() {
        let driver = std::future::pending::<()>();
        let incoming = async { sleep(Duration::from_millis(20)).await; Ok(7) };
        assert_eq!(timeout(LIMIT, accept_with_driver(driver, incoming)).await.unwrap(), Ok(Some(7)));
    }

    #[tokio::test]
    async fn connection_driver_can_retry_without_recreating_listener() {
        let driver = async { loop { sleep(Duration::from_millis(5)).await; } };
        let incoming = async { sleep(Duration::from_millis(35)).await; Ok(8) };
        assert_eq!(timeout(LIMIT, accept_with_driver(driver, incoming)).await.unwrap(), Ok(Some(8)));
    }

    #[test]
    fn accessory_sdp_record_has_matching_channel_and_language_base() {
        for (uuid, channel, name) in [
            (ACCESSORY_IAP2, 3, "Wireless iAP"),
            (CARPLAY_ACCESSORY, 4, "CarPlay"),
        ] {
            let xml = accessory_record(uuid, channel, name);
            assert!(xml.contains(&format!("<uuid value=\"{uuid}\" />")));
            assert!(xml.contains(&format!("<uint8 value=\"{channel}\" />")));
            assert!(xml.contains("<attribute id=\"0x0006\">"));
            assert!(xml.contains("<uint16 value=\"0x656e\" />"));
        }
    }

    #[tokio::test]
    async fn bytes_before_open_are_discarded() {
        let (mut writer, mut stdin) = duplex(64);
        writer.write_all(&MARKER).await.unwrap();
        let open = async {
            sleep(Duration::from_millis(50)).await;
            7
        };
        let end = timeout(LIMIT, drain_until(&mut stdin, open)).await.unwrap();
        assert_eq!(end, DrainEnd::Opened(7));

        writer.write_all(b"after").await.unwrap();
        let mut buf = [0u8; 16];
        let n = timeout(LIMIT, stdin.read(&mut buf)).await.unwrap().unwrap();
        assert_eq!(&buf[..n], b"after");
    }

    #[tokio::test]
    async fn stdin_eof_before_open_stops_waiting() {
        let (writer, mut stdin) = duplex(64);
        drop(writer);
        let end = timeout(LIMIT, drain_until(&mut stdin, std::future::pending::<()>()))
            .await
            .unwrap();
        assert_eq!(end, DrainEnd::StdinClosed);
    }

    #[tokio::test]
    async fn pump_moves_bytes_both_ways_and_flushes_stdout() {
        let (mut stdin_writer, stdin) = duplex(64);
        let (stdout_inner, mut stdout_reader) = duplex(64);
        let stdout = BufWriter::new(stdout_inner);
        let (rfcomm, mut peer) = duplex(64);
        let task = tokio::spawn(pump(stdin, stdout, rfcomm));

        stdin_writer.write_all(&MARKER).await.unwrap();
        let mut buf = [0u8; 6];
        timeout(LIMIT, peer.read_exact(&mut buf)).await.unwrap().unwrap();
        assert_eq!(buf, MARKER);

        peer.write_all(b"reply").await.unwrap();
        let mut out = [0u8; 5];
        timeout(LIMIT, stdout_reader.read_exact(&mut out)).await.unwrap().unwrap();
        assert_eq!(&out, b"reply");
        assert!(!task.is_finished());
        task.abort();
    }

    #[tokio::test]
    async fn pump_ends_when_rfcomm_closes_while_stdin_is_idle() {
        let (_stdin_writer, stdin) = duplex(64);
        let (stdout, _stdout_reader) = duplex(64);
        let (rfcomm, peer) = duplex(64);
        drop(peer);
        let end = timeout(LIMIT, pump(stdin, stdout, rfcomm)).await.unwrap();
        assert_eq!(end, Ok(PumpEnd::RfcommClosed));
    }

    #[tokio::test]
    async fn pump_ends_when_stdin_closes() {
        let (stdin_writer, stdin) = duplex(64);
        let (stdout, _stdout_reader) = duplex(64);
        let (rfcomm, _peer) = duplex(64);
        drop(stdin_writer);
        let end = timeout(LIMIT, pump(stdin, stdout, rfcomm)).await.unwrap();
        assert_eq!(end, Ok(PumpEnd::StdinClosed));
    }

    #[tokio::test]
    async fn pump_fails_when_stdout_is_gone() {
        let (_stdin_writer, stdin) = duplex(64);
        let (stdout, stdout_reader) = duplex(64);
        drop(stdout_reader);
        let (rfcomm, mut peer) = duplex(64);
        peer.write_all(b"x").await.unwrap();
        let end = timeout(LIMIT, pump(stdin, stdout, rfcomm)).await.unwrap();
        assert!(end.is_err());
    }
}
