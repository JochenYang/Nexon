/**
 * Tests bind local stubs to an OS-chosen port (`listen(0)`) and then fetch them. The OS may hand
 * out a port the Fetch standard refuses to connect to — this machine's range starts at 1024 — and
 * `fetch` then fails with "bad port" before any request is made. The service itself skips those
 * ports; this preload does the same for every test stub. It is loaded for the test run only,
 * through `--import`.
 *
 * The port is still chosen by the OS. Picking one at random instead can land in a range Windows
 * has reserved (EACCES), so a refused port is closed and asked for again.
 */

import net from "node:net";

const REFUSED = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

const original = net.Server.prototype.listen;

net.Server.prototype.listen = function patched(this: net.Server, ...args: unknown[]): net.Server {
  const [port, ...rest] = args;
  if (port !== 0) return (original as (...values: unknown[]) => net.Server).apply(this, args);
  const callback = rest.length > 0 && typeof rest[rest.length - 1] === "function"
    ? rest[rest.length - 1] as () => void
    : undefined;
  const middle = callback ? rest.slice(0, -1) : rest;
  const attempt = (): void => {
    (original as (...values: unknown[]) => net.Server).call(this, 0, ...middle, () => {
      const address = this.address();
      if (address && typeof address === "object" && REFUSED.has(address.port)) {
        this.close(() => attempt());
        return;
      }
      callback?.();
    });
  };
  return attempt();
};
