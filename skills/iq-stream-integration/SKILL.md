---
name: iq-stream-integration
description: Wires @iq-stream/iq-stream into an application so that an AI agent's answer travels from the backend to the browser through an IQ-Stream server, over Server-Sent Events, and survives page reloads and dropped connections. Covers configuring the client, minting the browser's ticket, publishing the agent's output, keeping the run alive, and reading the stream in the page (plain client, Vercel AI SDK useChat, AG-UI or CopilotKit). Use when the user asks to add or set up IQ-Stream, or to make an agent's streamed answer resumable or independent of the browser connection, and the agent is built with anything other than LangChain or Mastra. For those two, use iq-stream-langchain-integration or iq-stream-mastra-integration, which build on this one.
---

# Integrating IQ-Stream

IQ-Stream relays an agent's answer from the application's backend to the browsers waiting for it. The backend runs the agent and sends each chunk of the answer to the IQ-Stream server; the browser subscribes to the stream with a short-lived token. The run never depends on the browser connection staying open.

This skill teaches the moving parts and the rules that keep them correct. It does not prescribe where the code goes: the application decides that. Follow its conventions for routing, configuration, authentication, error handling and file layout, and treat every snippet below as the shape of a call, not as code to paste.

## The flow

1. The page sends the user's message to a route of the application's backend.
2. That route mints a **ticket** for a new stream (`{ streamId, token, url, expiresAt }`), opens a **publisher** for it, starts the agent without waiting for it, and answers the page with the ticket.
3. Each piece of the agent's output becomes one **frame** that the publisher sends to the IQ-Stream server. When the run is over, the publisher sends the **close line**: `end` or `fail`.
4. The page subscribes to `ticket.url` and receives the frames as they arrive. After a reload it asks the backend for a new ticket for the run in flight and receives the stream again from its first frame. A tab that arrives after the stream is gone loads the saved answer from the application.

## Before writing code

Read the application first. Ask the user only what the code does not answer.

- **How is the agent built?** LangChain JS or LangGraph.js: use the `iq-stream-langchain-integration` skill. Mastra: use `iq-stream-mastra-integration`. Anything else (the Vercel AI SDK's `streamText`, a model provider's SDK, a hand-written loop): this skill.
- **Where does the backend run?** A long-lived Node server, serverless functions, an edge runtime, or a worker fed by a job queue. This decides what keeps the run alive after the route has answered.
- **How does the page render the answer?** `useChat` of the Vercel AI SDK, an AG-UI front end such as CopilotKit, or rendering of its own. This decides what the backend publishes and what the page reads it with.
- **How are users authenticated, and where are conversations stored?** The ticket route sits behind the application's authentication, and the finished answer must be saved where the page can load it.
- **How does the application read configuration and secrets?**
- **Is there an endpoint that already streams the answer as its HTTP response?** That endpoint is usually what changes: it returns a ticket instead, and the agent's output goes to the publisher.

The README shipped with the installed package is the reference for its version: `node_modules/@iq-stream/iq-stream/README.md`, with the type declarations under `node_modules/@iq-stream/iq-stream/dist/`. Read them for any detail that is not here. Online: https://github.com/iq-stream/iq-stream-js/tree/main/packages/iq-stream

## 1. Install and configure

Install `@iq-stream/iq-stream` with the application's package manager. It needs Node 20.19 or later on the server, ships ES modules only and has no runtime dependency.

`IQClient` reads four settings from the environment when it is given no options:

| Variable | Meaning |
| --- | --- |
| `IQ_STREAM_URL` | How the backend reaches the IQ-Stream server. |
| `IQ_STREAM_PUBLIC_URL` | How browsers reach it, when that differs (an internal address for the backend, a public `https` one for browsers). Defaults to `IQ_STREAM_URL`. |
| `IQ_STREAM_APP_KEY` | The application's key on the IQ-Stream server. |
| `IQ_STREAM_APP_SECRET` | The application's secret, at least 32 bytes. Server only. |

Declare them wherever the application declares its configuration (an `.env.example`, a config schema, deployment manifests), without real values in committed files. The values come from the IQ-Stream server the user runs: ask for them, never invent them. When the application has a config module, pass `url`, `publicUrl`, `appKey` and `appSecret` from it instead.

Create one client per process, in a module that only server code imports:

```ts
import { IQClient } from '@iq-stream/iq-stream';

export const iq = new IQClient();   // or new IQClient({ url, publicUrl, appKey, appSecret })
```

The constructor throws when a setting is missing. If the application's build step loads server modules without the runtime environment, create the client on first use instead of at import time.

**The publisher is server code.** It holds the application secret. In a browser build `@iq-stream/iq-stream` resolves to a stub that throws when used, and the publisher refuses to start where a `document` exists. Never import the package root from code that ships to the page, and never expose the secret through a public environment prefix (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_` and the like). The page imports only the subpaths `/client`, `/fetch`, `/ai-sdk` and `/ag-ui`.

## 2. Mint the ticket

In the route that receives the user's message, after the application's own authentication and validation:

```ts
const ticket = await iq.ticket();                  // { streamId, token, url, expiresAt }
const publisher = iq.publisher(ticket.streamId);   // the request to the IQ-Stream server opens now
startRun(publisher /*, the user's input */);       // not awaited: see steps 3 and 4
return ticket;                                     // to the page, as this route answers (usually JSON)
```

- **One new stream id per answer.** `iq.ticket()` without arguments makes one. A regenerated answer or the next message gets a new ticket; never reuse an id.
- **A ticket is permission to read that answer.** Hand it only to a user who may read it, and put every route that hands out tickets behind the same authorization as the conversation.
- **Create the publisher in the same request.** A subscriber waits about 30 seconds for a publisher to appear. A run that may wait longer than that before it starts (a queued job) needs `iq.reserve(streamId)` in the route; see step 4.
- **The token expires.** `iq.ticket(streamId, ttl)` mints it for `ttl` seconds, an hour by default; the server refuses a ttl above its own maximum. A page that may read for longer passes a `refresh` to its reader (step 6).
- The ticket can travel to the page any way the application passes data: a JSON response, server-rendered props, a message on an existing socket. It carries no secret besides that read token.

Another order is possible: the page subscribes first, then asks the backend to start the run with the stream id and token it holds. The backend then checks them with `await iq.verify('sub', token, streamId)` before it publishes, so that the id provably came from this backend.

## 3. Publish the agent's output

The page's reader decides what a frame contains:

| The page reads with | The backend publishes, one per frame |
| --- | --- |
| `useChat` of the Vercel AI SDK | UI message chunks, as JSON. With `streamText`, `result.toUIMessageStream()` yields them. Use the same major version of `ai` on both sides. |
| An AG-UI front end | AG-UI events, as JSON. |
| Its own rendering | Whatever the application defines; JSON is the usual choice. |

The publishing loop has this shape:

```ts
import type { Publisher } from '@iq-stream/iq-stream';

async function publishRun(publisher: Publisher, run: AsyncIterable<unknown>) {
  let failed = false;
  try {
    for await (const chunk of run) {
      if (isErrorOrAbort(chunk)) failed = true;     // the protocol's own error or cancel event
      publisher.send(JSON.stringify(chunk));        // queued and flushed, never awaited
    }
    if (!failed) await saveAnswer();                // before the close line
  } catch (error) {
    failed = true;
    reportError(error);
    publisher.send(JSON.stringify(errorEvent));     // the protocol's error event, with a generic message
  }
  await publisher.close(failed ? 'fail' : 'end');
}
```

- **Close exactly once.** `end` when the answer finished, `fail` when it did not, a cancelled run included. The first outcome wins.
- **Choose the close line from what the run did**, not only from whether the loop threw. Some converters, `toUIMessageStream()` among them, turn a failure into an `error` chunk and then end normally. Watch for the protocol's error and cancel events (`error` and `abort` UI message chunks, AG-UI's `RUN_ERROR`).
- **The protocol's final event is a frame.** Send `finish`, `RUN_FINISHED`, `RUN_ERROR` or the `abort` chunk before the close line: it is what tells the page why the stream ended.
- **Save the answer before `close()`.** A tab that arrives after the close is told the frames are gone and loads the answer from the application.
- **Publishing never breaks the run.** By default an error on the way to the server is reported once (to the client's `errorHandler` option, or with `console.warn`), the publisher goes inert, and `send()` returns `false`. Keep running the agent and saving its answer anyway. Point `errorHandler` at the application's logger. `onError: 'raise'` makes `send()` and `close()` throw instead.
- **Do not send heartbeats.** While a tool runs and nothing is sent, the publisher writes keepalives by itself.
- **Mind the frame limit.** One frame is at most 65,536 bytes (`publisher.maxFrameBytes`; `publisher.frameSize(data)` measures one), and `send()` throws `FrameTooLarge` past it. Split long text deltas; replace a large tool result or file with a placeholder the page can load from the application. A stream holds at most 10 MiB and lasts at most one hour, unless the server sets other limits.
- **Prefer unnamed frames.** `send(data, 'name')` makes a named event, which a browser receives only when its reader announces the name.
- **Error messages reach the browser.** Do not put stack traces, file paths or provider errors into frames; log them on the server.
- `publisher.writable()` is a `WritableStream` for `pipeTo()`: closing it closes with `end`, aborting it with `fail`. It suits a source that errors when the run fails. It does not suit a converter that reports a failure as a chunk and ends normally; write the loop above for those.

## 4. Keep the run alive

The route answers before the run ends, so something else must keep the process working until the close line is sent:

- **Long-lived server:** start the loop without awaiting it (`void publishRun(...)`), and make sure nothing it does can become an unhandled rejection.
- **Serverless functions:** hand the promise to the platform's `waitUntil` or its equivalent; without it the invocation may be frozen once the response is sent. Check the function's maximum duration against the length of a run.
- **Edge runtimes and Workers:** the package resolves to its `fetch` build there by itself. A runtime that cannot stream a request body needs `new IQClient({ mode: 'batch' })`.
- **Job queue:** the route mints the ticket and enqueues the job with the stream id; the worker calls `iq.publisher(streamId)` and runs the agent. When the job may wait more than 30 seconds before it starts, call `await iq.reserve(streamId)` in the route. A failure handler that never had the publisher ends the stream with `await iq.closeStream(streamId, 'fail')`.

A stream belongs to the publisher that started it: another process cannot take it over.

## 5. Resume and stop

A chat interface usually needs two more backend routes. Shape them like the application's other routes and put them behind the same authorization.

- **Resume.** Returns a new ticket for the run in flight of a conversation, `await iq.ticket(streamId)` with the stored id, or an empty answer (such as `204`) when there is none. The page calls it after a reload. Record `conversation → streamId` when a run starts and remove it when the run ends: in memory for a single process, in the application's shared store when several instances serve it.
- **Stop.** Cancels the run, typically through an `AbortController` whose signal the agent was given. A page that stops listening does not stop the run; only this route does. With several instances, the request must reach the process that runs it. A cancelled run sends its protocol's cancel event and closes with `fail`.

## 6. Read the stream in the page

Pick the reader by what the page renders with. All of them live in subpaths that are safe in a browser bundle.

**`useChat` of the Vercel AI SDK** (`ai` 5 or later):

```ts
import { useChat } from '@ai-sdk/react';
import { chatTransport } from '@iq-stream/iq-stream/ai-sdk';

// postToStartRoute, fetchRunInFlight and requestStop are the application's own calls to its routes.
const transport = chatTransport({
  start: (request) => postToStartRoute(request),          // { chatId, messages, trigger, messageId, … } → the ticket
  resume: ({ chatId }) => fetchRunInFlight(chatId),        // the resume route's ticket, or null when none
  stop: (ticket) => { void requestStop(ticket.streamId); },
});

const chat = useChat({ id: chatId, transport, resume: true });
```

`resume: true` is what continues an answer after a reload. `start` sends the backend what its handler reads, in the form it reads it.

**AG-UI** (`@ag-ui/client` 1 or later with `rxjs` 7, peer dependencies of this entry only): `StreamAgent` from `@iq-stream/iq-stream/ag-ui` extends `AbstractAgent` and takes `start(input)` returning the ticket and `stop(ticket)`. CopilotKit and other AG-UI front ends accept it where they accept an `HttpAgent`.

**Anything else:** `subscribe` from `@iq-stream/iq-stream/client`.

```ts
import { subscribe } from '@iq-stream/iq-stream/client';

const subscription = subscribe(ticket.url, {
  onFrame: (frame) => render(JSON.parse(frame.data)),
  onClose: (outcome) => { /* see the table */ },
});
// subscription.close() when the view goes away
```

`frames(url, { parse: JSON.parse })` from the same subpath gives the stream as a `ReadableStream` instead.

A subscription ends exactly once, with one outcome, and the page must handle each:

| Outcome | What the page does |
| --- | --- |
| `end` | The answer is complete. |
| `fail` | The run failed or was cancelled; `reason` says why. Show it as such. |
| `gone` | The stream is over and frames this tab missed no longer exist. Load the answer from the application. |
| `refused` | The token was invalid or expired, or the server refused. Get a new ticket or retry later. |
| `closed` | The page closed the subscription itself. |

- **Close what you open** when the view unmounts or the page navigates away: a stream takes ten subscribers by default.
- **Long answers:** pass `retry: { attempts, refresh }`, where `refresh` calls the resume route and returns the new ticket's `url`; the reader reopens from the last frame it received.
- **Named frames** must be listed in `events: [...]`.
- **The token is in the URL** by default, because `EventSource` can carry it nowhere else, and proxies may log it. When that matters, read with `fetchSource` from `@iq-stream/iq-stream/fetch`, which sends it as a header. The package README shows how, for the plain client and for both bridges, and what it costs.

## 7. Test

- Backend code that uses the publisher runs in a Node test environment, never under jsdom or another DOM environment.
- `RecordingPublisher` from `@iq-stream/iq-stream/testing` (Node only) has the publisher's surface in memory and records the frames and the close outcome: pass it where the code takes a `Publisher`.
- `FakeEventSource` from `@iq-stream/iq-stream/client/testing` is a source a test drives by hand; pass it to the reader as the `EventSource` option.
- By hand, against a real server: send a message and reload in the middle of the answer (it continues); open the conversation after the answer ended (it loads from the application); stop an answer (the run stops in the backend, not only in the page).

## Checklist

- The secret and the package root are used in server code only; the page imports subpaths only.
- Every route that hands out a ticket is behind the application's authorization.
- Each answer gets a new stream id.
- The start route answers at once, and something keeps the run alive until the close line.
- Each run sends its protocol's final event, then closes exactly once, with `fail` for failures and cancels.
- The answer is saved before the close, and the page loads it on `gone`.
- Frames stay under 64 KiB and carry no internal error details.
- Resume and stop routes exist when the interface needs them.
- The page closes its subscriptions.
