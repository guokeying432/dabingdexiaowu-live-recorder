// Keep the local app server alive while this recorder page is open.
if (location.hostname === '127.0.0.1') {
  const ping = () => fetch('/__heartbeat', { cache: 'no-store' }).catch(() => {});
  ping();
  setInterval(ping, 30_000);
}
