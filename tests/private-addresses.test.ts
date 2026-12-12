import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";

import { isBlockedAddress, isForbiddenTarget } from "../src/providers/probe.js";
import { browserOpenHeld } from "../src/policy.js";

const require = createRequire(import.meta.url);
const { privateAddress, pageNavigationRefused } = require("../desktop/browser-guard.js") as {
  privateAddress: (value: string) => boolean;
  pageNavigationRefused: (value: string, inFrame?: boolean) => boolean;
};

/**
 * The service decides what the model's own open and the fetch tool may reach; the desktop main
 * process decides what the built-in browser's page may navigate to. The two cannot share one
 * function (one is TypeScript run from source, the other the desktop's CommonJS), so this one table
 * is put to all of them: a range added to one and not the other fails here instead of passing
 * unnoticed.
 */
const table = JSON.parse(readFileSync(new URL("./fixtures/private-addresses.json", import.meta.url), "utf8")) as {
  local: string[];
  public: string[];
};

/** The address as the browser reads it: a URL, where an IPv6 literal keeps its brackets and loses its scope. */
function asUrl(host: string): string {
  const bare = host.split("%")[0];
  return net.isIP(bare) === 6 ? `http://[${bare}]/` : `http://${bare}/`;
}

/** An address with a scope suffix is not something the address parser reads, so no URL question is asked of it. */
const scoped = (host: string) => host.includes("%");

test("private addresses: the service, the desktop's browser and the two decisions agree on every address in the table", () => {
  const disagreements: string[] = [];
  for (const [expected, hosts] of [[true, table.local], [false, table.public]] as const) {
    for (const host of hosts) {
      // The classifiers each side is built on.
      const service = net.isIP(host.split("%")[0]) !== 0 ? isBlockedAddress(host) : isForbiddenTarget(host);
      const desktop = privateAddress(asUrl(host));
      if (service !== expected) disagreements.push(`the service classifier says ${service}: ${host}`);
      if (desktop !== expected) disagreements.push(`the desktop classifier says ${desktop}: ${host}`);
      if (scoped(host)) continue;
      // And the two functions that decide with them: whether an open is put to the person first,
      // and whether a page may go there. A range one classifier knows and the other does not shows
      // up here as an open that is asked and then refused.
      const opened = browserOpenHeld(asUrl(host)) === "address";
      if (opened !== expected) disagreements.push(`the open verdict says ${opened}: ${host}`);
      const navigated = pageNavigationRefused(asUrl(host));
      if (navigated !== expected) disagreements.push(`the page rule says ${navigated}: ${host}`);
    }
  }
  assert.deepEqual(disagreements, []);
});

test("private addresses: an IPv4 address written inside an IPv6 literal is judged as that IPv4 address", () => {
  // The browser normalizes `::ffff:127.0.0.1` to `::ffff:7f00:1`; read as a host name and a port
  // that would pass as a public site.
  for (const spelling of ["http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[0:0:0:0:0:ffff:7f00:1]/", "http://[::FFFF:127.0.0.1]:8080/"]) {
    assert.equal(privateAddress(spelling), true, spelling);
  }
  assert.equal(privateAddress("http://[::ffff:169.254.169.254]/"), true);
  assert.equal(privateAddress("http://[::ffff:8.8.8.8]/"), false);
  assert.equal(isBlockedAddress("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedAddress("::ffff:7f00:1"), true);
  assert.equal(isBlockedAddress("::ffff:8.8.8.8"), false);
});

test("private addresses: the browser's own spelling of an IPv4 address is judged as that address", () => {
  // The address parser turns these into the dotted form before anything else sees them.
  for (const spelling of ["http://127.1/", "http://0x7f.0.0.1/", "http://2130706433/", "http://0177.0.0.1/", "http://127.000.000.001/"]) {
    assert.equal(privateAddress(spelling), true, spelling);
    assert.equal(pageNavigationRefused(spelling), true, spelling);
    assert.equal(browserOpenHeld(spelling), "address", spelling);
  }
  // Every trailing dot goes before that: with one left these read as names.
  for (const spelling of ["http://127.0.0.1../", "http://localhost../"]) {
    assert.equal(privateAddress(spelling), true, spelling);
    assert.equal(browserOpenHeld(spelling), "address", spelling);
  }
});

test("private addresses: names that mean this machine are the browser rule's to read", () => {
  // The service's classifiers are asked about addresses, and about the names of metadata endpoints.
  for (const value of ["http://localhost/", "http://LOCALHOST./", "http://a.localhost/", "http://printer.local/"]) {
    assert.equal(privateAddress(value), true, value);
    assert.equal(pageNavigationRefused(value), true, value);
    assert.equal(browserOpenHeld(value), "address", value);
  }
  assert.equal(browserOpenHeld("http://localhost.example.com/"), null);
});

test("private addresses: the metadata rule reads an IPv4 address inside translated, 6to4 and NAT64 IPv6 literals", () => {
  for (const value of [
    "::ffff:0:169.254.169.254", "2002:a9fe:a9fe::", "::ffff:0:100.100.100.200", "2002:6464:64c8::",
    "64:ff9b::a9fe:a9fe", "[::ffff:0:169.254.169.254]", "169.254.169.254..",
  ]) {
    assert.equal(isForbiddenTarget(value), true, value);
  }
  // Private, but not a metadata endpoint: the blocked-address rule holds it, this one does not
  // need to.
  for (const value of ["::ffff:0:127.0.0.1", "2002:7f00:1::", "::ffff:0:10.0.0.1", "2002:a00:1::", "64:ff9b::7f00:1", "fec0::1"]) {
    assert.equal(isForbiddenTarget(value), false, value);
    assert.equal(isBlockedAddress(value), true, value);
  }
  for (const value of ["::ffff:0:8.8.8.8", "2002:808:808::", "64:ff9b::808:808", "64:ff9b:2::1"]) {
    assert.equal(isForbiddenTarget(value), false, value);
    assert.equal(isBlockedAddress(value), false, value);
  }
  // NAT64's local-use block is held whole, whatever IPv4 address is written into it: a network may
  // translate through a longer prefix inside it, so the address cannot be found with certainty.
  for (const value of ["64:ff9b:1:808:8:800::", "64:ff9b:1:7f00:0:100::", "64:ff9b:1:1234:7f:0:100:0"]) {
    assert.equal(isForbiddenTarget(value), true, value);
    assert.equal(isBlockedAddress(value), true, value);
  }
});
