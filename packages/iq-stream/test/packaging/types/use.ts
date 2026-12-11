// Every entry point, as an application would import it. `tsc` must accept this under each resolution mode.
import { IQClient, FrameTooLarge, type Publisher, type PublishResult } from '@iq-stream/iq-stream';
import { subscribe, frames, IQStreamError, type Outcome } from '@iq-stream/iq-stream/client';
import { fetchSource } from '@iq-stream/iq-stream/fetch';
import { chatTransport } from '@iq-stream/iq-stream/ai-sdk';
import { StreamAgent } from '@iq-stream/iq-stream/ag-ui';
import { FakeEventSource } from '@iq-stream/iq-stream/client/testing';

const client = new IQClient({ url: 'http://127.0.0.1:8080', appKey: 'app', appSecret: 'x'.repeat(32) });
const publisher: Publisher = client.publisher(client.newStreamId());
const sent: boolean = publisher.send('{"type":"x"}');
const result: Promise<PublishResult> = publisher.close('end');

const subscription = subscribe('http://127.0.0.1:8080/x', { onFrame(frame) { frame.data.toUpperCase(); }, onClose(outcome: Outcome) { outcome.type; } });
const stream: ReadableStream<{ a: number }> = frames('http://127.0.0.1:8080/x', { parse: (data) => JSON.parse(data) as { a: number } });
const transport = chatTransport({ start: async () => ({ url: 'http://127.0.0.1:8080/x' }) });

// The README's `open` for a bridge that keeps the token out of the URL.
const open = (ticket: { url: string }, signal?: AbortSignal) =>
  frames(({ lastEventId, url }) => fetchSource(url ?? ticket.url, { lastEventId }), { parse: JSON.parse, signal });
const viaFetch = chatTransport({ start: async () => ({ url: 'http://127.0.0.1:8080/x' }), open });
const agent = new StreamAgent({ start: async () => ({ url: 'http://127.0.0.1:8080/x' }), open });

export { FrameTooLarge, IQStreamError, FakeEventSource, StreamAgent, fetchSource, sent, result, subscription, stream, transport, viaFetch, agent };
