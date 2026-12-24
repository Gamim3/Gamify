/**
 * Local LAN Cast Discovery (mDNS Chromecast/AirPlay + SSDP DLNA/DIAL Smart TVs)
 *
 * Runs directly in the Electron main process on the user's host network so TVs
 * and speakers are detected even when the Companion server runs in Docker bridge
 * mode or on a remote LXC/VPS where multicast broadcasts cannot reach.
 */
const dgram = require("node:dgram");
const http = require("node:http");
const os = require("node:os");

const SSDP_ADDR = "239.255.255.250";
const SSDP_PORT = 1900;
const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;

function encodeDnsName(name) {
  const parts = name.split(".").filter(Boolean);
  const chunks = [];
  for (const part of parts) {
    const b = Buffer.from(part, "utf8");
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function buildMdnsPtrQuery(serviceName) {
  const header = Buffer.from([
    0x00, 0x00, // ID
    0x00, 0x00, // Flags (standard query)
    0x00, 0x01, // QDCOUNT = 1
    0x00, 0x00, // ANCOUNT
    0x00, 0x00, // NSCOUNT
    0x00, 0x00, // ARCOUNT
  ]);
  const qname = encodeDnsName(serviceName);
  const qtail = Buffer.from([
    0x00, 0x0c, // QTYPE = PTR (12)
    0x00, 0x01, // QCLASS = IN (1)
  ]);
  return Buffer.concat([header, qname, qtail]);
}

function readDnsName(buf, offset, depth = 0) {
  if (depth > 16 || offset >= buf.length) return { name: "", nextOffset: offset };
  const labels = [];
  let pos = offset;
  let jumped = false;
  let endPos = offset;
  while (pos < buf.length) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) endPos = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) break;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) endPos = pos + 2;
      jumped = true;
      const sub = readDnsName(buf, ptr, depth + 1);
      if (sub.name) labels.push(sub.name);
      break;
    }
    pos += 1;
    if (pos + len > buf.length) break;
    labels.push(buf.subarray(pos, pos + len).toString("utf8"));
    pos += len;
    if (!jumped) endPos = pos;
  }
  return { name: labels.join("."), nextOffset: endPos };
}

function parseMdnsPacket(buf) {
  if (!buf || buf.length < 12) return [];
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);
  let offset = 12;

  for (let i = 0; i < qdCount && offset < buf.length; i++) {
    const r = readDnsName(buf, offset);
    offset = r.nextOffset + 4;
  }

  const totalRecords = anCount + nsCount + arCount;
  const records = [];
  for (let i = 0; i < totalRecords && offset + 10 <= buf.length; i++) {
    const r = readDnsName(buf, offset);
    offset = r.nextOffset;
    if (offset + 10 > buf.length) break;
    const type = buf.readUInt16BE(offset);
    const rdlength = buf.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdlength > buf.length) break;
    const rdataStart = offset;
    const rdata = buf.subarray(rdataStart, rdataStart + rdlength);
    offset += rdlength;

    if (type === 1 && rdlength === 4) {
      // A record (IPv4)
      const ip = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
      records.push({ type: "A", name: r.name.toLowerCase(), ip });
    } else if (type === 33 && rdlength >= 7) {
      // SRV record
      const port = rdata.readUInt16BE(4);
      const target = readDnsName(buf, rdataStart + 6).name.toLowerCase();
      records.push({ type: "SRV", name: r.name.toLowerCase(), port, target });
    } else if (type === 16) {
      // TXT record
      const txt = {};
      let p = 0;
      while (p < rdata.length) {
        const l = rdata[p++];
        if (l === 0 || p + l > rdata.length) break;
        const entry = rdata.subarray(p, p + l).toString("utf8");
        p += l;
        const eq = entry.indexOf("=");
        if (eq > 0) {
          txt[entry.slice(0, eq)] = entry.slice(eq + 1);
        }
      }
      records.push({ type: "TXT", name: r.name.toLowerCase(), txt });
    }
  }
  return records;
}

function scanMdnsLan(timeoutMs = 2200) {
  return new Promise((resolve) => {
    const aByHost = new Map();
    const srvByInst = new Map();
    const txtByInst = new Map();

    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      try {
        sock.close();
      } catch {
        // ignore
      }
      const targets = [];
      for (const [instName, srv] of srvByInst.entries()) {
        const isCast = instName.includes("_googlecast._tcp");
        const isAirPlay = instName.includes("_airplay._tcp");
        if (!isCast && !isAirPlay) continue;
        const host = aByHost.get(srv.target) || srv.target;
        if (!host || !/^\d+\.\d+\.\d+\.\d+$/.test(host)) continue;
        const txt = txtByInst.get(instName) || {};
        const friendly =
          txt.fn ||
          instName.split("._")[0].replace(/-\w{20,}$/, "").trim() ||
          (isCast ? "Chromecast TV" : "AirPlay Receiver");
        const model = txt.md || txt.model || (isCast ? "Google Cast" : "AirPlay");
        const protocol = isCast ? "chromecast" : "airplay";
        const port = srv.port || (isCast ? 8009 : 7000);
        targets.push({
          targetId: `lan-${protocol}-${host}-${port}`,
          name: friendly,
          protocol,
          host,
          port,
          model,
          isManual: false,
          online: true,
        });
      }
      resolve(targets);
    };

    sock.on("error", () => done());
    sock.on("message", (msg, rinfo) => {
      const records = parseMdnsPacket(msg);
      for (const rec of records) {
        if (rec.type === "A") aByHost.set(rec.name, rec.ip);
        else if (rec.type === "SRV") {
          srvByInst.set(rec.name, { port: rec.port, target: rec.target });
          if (rinfo?.address && !aByHost.has(rec.target)) {
            aByHost.set(rec.target, rinfo.address);
          }
        } else if (rec.type === "TXT") {
          txtByInst.set(rec.name, { ...(txtByInst.get(rec.name) || {}), ...rec.txt });
        }
      }
    });

    sock.bind(0, () => {
      try {
        sock.setMulticastTTL(255);
      } catch {
        // ignore
      }
      const qCast = buildMdnsPtrQuery("_googlecast._tcp.local");
      const qAirPlay = buildMdnsPtrQuery("_airplay._tcp.local");
      try {
        sock.send(qCast, 0, qCast.length, MDNS_PORT, MDNS_ADDR);
        sock.send(qAirPlay, 0, qAirPlay.length, MDNS_PORT, MDNS_ADDR);
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!finished) {
          try {
            sock.send(qCast, 0, qCast.length, MDNS_PORT, MDNS_ADDR);
          } catch {
            // ignore
          }
        }
      }, 650);
    });

    setTimeout(done, timeoutMs);
  });
}

function fetchXmlSimple(urlStr, timeoutMs = 1800) {
  return new Promise((resolve) => {
    try {
      const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          resolve("");
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          if (body.length < 64 * 1024) body += c;
        });
        res.on("end", () => resolve(body));
      });
      req.on("timeout", () => {
        req.destroy();
        resolve("");
      });
      req.on("error", () => resolve(""));
    } catch {
      resolve("");
    }
  });
}

function extractXmlTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, "i"));
  return m ? m[1].trim() : "";
}

function scanSsdpLan(timeoutMs = 2200) {
  return new Promise((resolve) => {
    const locations = new Map();
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let finished = false;

    const done = async () => {
      if (finished) return;
      finished = true;
      try {
        sock.close();
      } catch {
        // ignore
      }
      const targets = [];
      const entries = Array.from(locations.entries()).slice(0, 20);
      await Promise.all(
        entries.map(async ([location, meta]) => {
          let parsed;
          try {
            parsed = new URL(location);
          } catch {
            return;
          }
          const host = parsed.hostname;
          if (!host) return;
          const xml = await fetchXmlSimple(location);
          const friendlyName = extractXmlTag(xml, "friendlyName") || meta.server || `Smart TV (${host})`;
          const modelName = extractXmlTag(xml, "modelName") || "UPnP / DLNA Renderer";
          const manufacturer = extractXmlTag(xml, "manufacturer");
          const lowerAll = `${friendlyName} ${modelName} ${manufacturer} ${meta.st}`.toLowerCase();
          const isSonos = lowerAll.includes("sonos");
          const isCastDial =
            meta.st.includes("dial-multiscreen") &&
            (lowerAll.includes("chromecast") || lowerAll.includes("google") || lowerAll.includes("eureka"));
          const protocol = isSonos ? "sonos" : isCastDial ? "chromecast" : "dlna";
          const port = isCastDial ? 8009 : Number(parsed.port) || 80;
          targets.push({
            targetId: `lan-${protocol}-${host}-${port}`,
            name: friendlyName,
            protocol,
            host,
            port,
            model: modelName,
            descriptionUrl: location,
            isManual: false,
            online: true,
          });
        })
      );
      resolve(targets);
    };

    sock.on("error", () => void done());
    sock.on("message", (msg) => {
      const text = msg.toString("utf8");
      const locMatch = text.match(/^LOCATION:\s*(.+)$/im);
      if (!locMatch) return;
      const location = locMatch[1].trim();
      const stMatch = text.match(/^ST:\s*(.+)$/im);
      const srvMatch = text.match(/^SERVER:\s*(.+)$/im);
      const st = stMatch ? stMatch[1].trim() : "";
      const isMedia =
        /MediaRenderer|AVTransport|dial-multiscreen|ZonePlayer/i.test(st) ||
        /MediaRenderer|AVTransport|Sonos|TV|DLNA/i.test(text);
      if (!isMedia) return;
      if (!locations.has(location)) {
        locations.set(location, {
          st,
          server: srvMatch ? srvMatch[1].trim() : "",
        });
      }
    });

    const searchTargets = [
      "urn:schemas-upnp-org:device:MediaRenderer:1",
      "urn:dial-multiscreen-org:service:dial:1",
      "urn:schemas-upnp-org:service:AVTransport:1",
    ];

    sock.bind(0, () => {
      try {
        sock.setMulticastTTL(2);
      } catch {
        // ignore
      }
      for (const st of searchTargets) {
        const packet = Buffer.from(
          [
            "M-SEARCH * HTTP/1.1",
            `HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
            'MAN: "ssdp:discover"',
            "MX: 2",
            `ST: ${st}`,
            "",
            "",
          ].join("\r\n"),
          "utf8"
        );
        try {
          sock.send(packet, 0, packet.length, SSDP_PORT, SSDP_ADDR);
        } catch {
          // ignore
        }
      }
    });

    setTimeout(() => void done(), timeoutMs);
  });
}

async function scanLocalLanCastTargets() {
  const [mdnsTargets, ssdpTargets] = await Promise.all([
    scanMdnsLan(2200),
    scanSsdpLan(2200),
  ]);
  const deduped = new Map();
  for (const t of [...mdnsTargets, ...ssdpTargets]) {
    const key = `${t.protocol}:${t.host}:${t.port}`;
    if (!deduped.has(key)) {
      deduped.set(key, t);
    }
  }
  const hasLanInterface = Object.values(os.networkInterfaces())
    .flat()
    .some((i) => i && i.family === "IPv4" && !i.internal);
  return {
    targets: Array.from(deduped.values()),
    diagnostics: {
      multicastAvailable: hasLanInterface,
      dockerBridgeSuspected: false,
      mdnsEnabled: true,
      ssdpEnabled: true,
      lastScanAt: Date.now(),
      message:
        deduped.size > 0
          ? `Local LAN scan found ${deduped.size} Cast/DLNA device${deduped.size === 1 ? "" : "s"}.`
          : "Local LAN mDNS/SSDP scan completed — no TVs or speakers responded on this subnet.",
    },
  };
}

module.exports = {
  scanLocalLanCastTargets,
};
