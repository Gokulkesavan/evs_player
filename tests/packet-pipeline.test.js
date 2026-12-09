const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
function extract(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.notEqual(start, -1, 'missing start marker: ' + startMarker);
  assert.notEqual(end, -1, 'missing end marker: ' + endMarker);
  return html.slice(start, end);
}

const tcpSource = extract('const MAX_TCP_STREAM_BYTES =', 'function latin1(buf, a, b){');
const rtcpSource = extract('function isRTCPPacket(d){', 'function tryRTP(d){');
const timestampSource = extract('function findPacketTs(stream, byteOffset){', 'function parseSipMessagesFromStream');
const tcpContext = vm.createContext({});
vm.runInContext(tcpSource + '\nthis.api = { reassembleTcpStreams, MAX_TCP_STREAM_BYTES, MAX_TCP_REASSEMBLY_BYTES };', tcpContext);
const tcp = tcpContext.api;
const rtcpContext = vm.createContext({});
vm.runInContext(rtcpSource + '\nthis.isRTCPPacket = isRTCPPacket;', rtcpContext);
const isRTCPPacket = rtcpContext.isRTCPPacket;
const tsContext = vm.createContext({});
vm.runInContext(timestampSource + '\nthis.findPacketTs = findPacketTs;', tsContext);
const findPacketTs = tsContext.findPacketTs;

const src = '192.0.2.10', dst = '198.51.100.20';
function segment(seq, flags, payload, ts) {
  return {
    no: Math.round(ts * 10) + 1, ts, src, dst, srcPort: 5060, dstPort: 5061,
    tcp: { seq: seq >>> 0, flags, payload: Buffer.from(payload || '', 'ascii') }
  };
}
function bytes(stream) { return Buffer.from(stream.bytes).toString('ascii'); }
function rtcpHeader(packetType, wordsMinusOne, count = 0) {
  const length = (wordsMinusOne + 1) * 4;
  const packet = new Uint8Array(length);
  packet[0] = 0x80 | count;
  packet[1] = packetType;
  packet[2] = (wordsMinusOne >>> 8) & 0xff;
  packet[3] = wordsMinusOne & 0xff;
  return packet;
}

test('TCP reassembly splits reused 4-tuples into new SYN generations', () => {
  const first = 'INVITE sip:a@example.test SIP/2.0\r\n';
  const second = 'BYE sip:b@example.test SIP/2.0\r\n';
  const streams = tcp.reassembleTcpStreams([
    segment(1000, 0x02, '', 0),
    segment(1001, 0x18, first, 0.1),
    segment(1001 + first.length, 0x11, '', 0.2),
    segment(9000, 0x02, '', 5),
    segment(9001, 0x18, second, 5.1)
  ]);
  assert.equal(streams.length, 2);
  assert.equal(bytes(streams[0]), first);
  assert.equal(bytes(streams[1]), second);
});

test('TCP retransmitted SYN with same ISN stays in one generation', () => {
  const streams = tcp.reassembleTcpStreams([
    segment(2000, 0x02, '', 0),
    segment(2000, 0x02, '', 0.01),
    segment(2001, 0x18, 'SIP/2.0 200 OK\r\n', 0.02)
  ]);
  assert.equal(streams.length, 1);
  assert.equal(bytes(streams[0]), 'SIP/2.0 200 OK\r\n');
});

test('TCP sparse sequence ranges remain separate and are not zero-filled', () => {
  const farOffset = 0x30000000;
  const streams = tcp.reassembleTcpStreams([
    segment(3000, 0x02, '', 0),
    segment(3001, 0x18, 'INVITE', 0.1),
    segment(3001 + farOffset, 0x18, 'BYE', 1)
  ]);
  assert.equal(streams.length, 2);
  assert.deepEqual(Array.from(streams, s => s.bytes.length), [6, 3]);
  assert.equal(bytes(streams[0]), 'INVITE');
  assert.equal(bytes(streams[1]), 'BYE');
  assert.ok(streams.stats.allocatedBytes < 100);
});

test('TCP conflicting same-range retransmissions are discarded', () => {
  const streams = tcp.reassembleTcpStreams([
    segment(4000, 0x02, '', 0),
    segment(4001, 0x18, 'abcdef', 0.1),
    segment(4001, 0x18, 'ABCDEF', 0.2)
  ]);
  assert.equal(streams.length, 0);
  assert.equal(streams.stats.conflictingRuns, 1);
});

test('TCP oversized contiguous run is rejected before allocation', () => {
  const payload = Buffer.alloc(tcp.MAX_TCP_STREAM_BYTES + 1, 0x41);
  const streams = tcp.reassembleTcpStreams([
    segment(5000, 0x02, '', 0),
    { no: 2, ts: 0.1, src, dst, srcPort: 5060, dstPort: 5061,
      tcp: { seq: 5001, flags: 0x18, payload } }
  ]);
  assert.equal(streams.length, 0);
  assert.equal(streams.stats.oversizedRuns, 1);
});

test('RTCP validator recognizes Sender Report and Receiver Report', () => {
  assert.equal(isRTCPPacket(rtcpHeader(200, 6)), true);
  assert.equal(isRTCPPacket(rtcpHeader(201, 1)), true);
});

test('RTCP validator recognizes compound packets and rejects malformed lengths', () => {
  const sr = rtcpHeader(200, 6);
  const sdes = rtcpHeader(202, 2, 1);
  const compound = new Uint8Array(sr.length + sdes.length);
  compound.set(sr);
  compound.set(sdes, sr.length);
  assert.equal(isRTCPPacket(compound), true);

  const malformed = rtcpHeader(201, 1);
  malformed[3] = 4;
  assert.equal(isRTCPPacket(malformed), false);
});

test('RTCP validator does not classify ordinary RTP as RTCP', () => {
  const rtp = new Uint8Array(160);
  rtp[0] = 0x80;
  rtp[1] = 0xe8;
  assert.equal(isRTCPPacket(rtp), false);
});

test('TCP SIP timestamp maps a message byte offset to its packet arrival', () => {
  const packets = [
    segment(6000, 0x02, '', 0),
    segment(6001, 0x18, 'INVITE', 0.1),
    segment(6007, 0x18, 'BYE', 0.2)
  ];
  const stream = { packets, baseOffset: 0 };
  assert.equal(findPacketTs(stream, 0), 0.1);
  assert.equal(findPacketTs(stream, 6), 0.2);
});


const sdpSource = extract('function canonicalIpAddress(value){', '/* Detect exact RTP copies carried on multiple observed network legs.');
const correlationSource = extract('function correlateRTPToSDP(streams, sdpMedia){', '/* ============================================================================\\n * 10. EVS stream analysis');
const sdpContext = vm.createContext({});
vm.runInContext(sdpSource + '\\n' + correlationSource +
  '\\nthis.api = { canonicalIpAddress, correlateRTPToSDP };', sdpContext);
const sdpApi = sdpContext.api;

function sdpCandidate({addr = '198.51.100.20', port = 4000, pt = 96,
                       callId = 'call-a', ts = 0.5, name = 'EVS',
                       rate = 16000, fmtp = 'br= bitrate'} = {}) {
  return {
    addr, port, callId, sip: { callId, ts },
    codecs: [{ pt, name, rate, fmtp, isEVS: name.toUpperCase() === 'EVS' }]
  };
}
function rtpStream({src = '192.0.2.10', dst = '198.51.100.20',
                    sport = 30000, dport = 4000, pt = 96,
                    firstTs = 1, lastTs = 2} = {}) {
  return {
    src, dst, sport, dport, pt, firstTs, lastTs,
    quality: { jitterTicks: 16, maxVariationTicks: 32 }
  };
}

test('SDP correlation confirms only a unique exact endpoint/PT match active before RTP', () => {
  const stream = rtpStream();
  sdpApi.correlateRTPToSDP([stream], [sdpCandidate()]);
  assert.equal(stream.sdpMatchConfirmed, true);
  assert.equal(stream.sdpMatchStatus, 'confirmed');
  assert.equal(stream.sdpMatch.codec.isEVS, true);
  assert.equal(stream.quality.clockRate, 16000);
});

test('SDP port/PT coincidence is diagnostic only, never a confirmed match', () => {
  const stream = rtpStream();
  sdpApi.correlateRTPToSDP([stream], [
    sdpCandidate({ addr: '203.0.113.99', port: 4000 })
  ]);
  assert.equal(stream.sdpMatchConfirmed, false);
  assert.equal(stream.sdpMatch, null);
  assert.equal(stream.sdpMatchStatus, 'weak');
});

test('SDP correlation rejects endpoint/PT candidates from multiple Call-IDs', () => {
  const stream = rtpStream();
  sdpApi.correlateRTPToSDP([stream], [
    sdpCandidate({ callId: 'call-a', ts: 0.4 }),
    sdpCandidate({ callId: 'call-b', ts: 0.6 })
  ]);
  assert.equal(stream.sdpMatchConfirmed, false);
  assert.equal(stream.sdpMatchStatus, 'ambiguous');
});

test('SDP observed after the first RTP packet cannot authorize the stream', () => {
  const stream = rtpStream({ firstTs: 1, lastTs: 2 });
  sdpApi.correlateRTPToSDP([stream], [sdpCandidate({ ts: 1.1 })]);
  assert.equal(stream.sdpMatchConfirmed, false);
  assert.equal(stream.sdpMatchStatus, 'not-active-at-first-packet');
});

test('SDP codec renegotiation during an RTP stream prevents a single mapping', () => {
  const stream = rtpStream({ firstTs: 1, lastTs: 3 });
  sdpApi.correlateRTPToSDP([stream], [
    sdpCandidate({ ts: 0.5, fmtp: 'br= bitrate; bw=wb' }),
    sdpCandidate({ ts: 2, fmtp: 'br= bitrate; bw=swb' })
  ]);
  assert.equal(stream.sdpMatchConfirmed, false);
  assert.equal(stream.sdpMatchStatus, 'renegotiated-during-stream');
});

test('SDP address normalization handles equivalent IPv4 and IPv6 forms', () => {
  assert.equal(sdpApi.canonicalIpAddress('198.51.100.20'), '4:198.51.100.20');
  assert.equal(sdpApi.canonicalIpAddress('2001:db8::1'),
               sdpApi.canonicalIpAddress('2001:0db8:0:0:0:0:0:1'));
});
