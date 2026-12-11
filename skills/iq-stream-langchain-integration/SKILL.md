---
name: iq-stream-langchain-integration
description: Wires @iq-stream/iq-stream-langchain into an application whose agent is built with LangChain JS or LangGraph.js (createAgent, a compiled StateGraph, a chat model), so that the run is published to an IQ-Stream server and the browser reads it over Server-Sent Events, resuming after reloads and dropped connections. Covers choosing the wire format (AI SDK UI message chunks for useChat, LangGraph protocol events, or a format of your own), the start, resume and stop routes, cancellation, saving the answer, and keeping the run alive. Use when the user asks to add IQ-Stream, or resumable or background streaming of an agent's answer, to a LangChain or LangGraph application.
---

# Integrating IQ-Stream with LangChain and LangGraph

`@iq-stream/iq-stream-langchain` reads the stream the application already gets from `agent.stream()`, `graph.stream()` or `streamEvents()` and publishes it through the publisher of `@iq-stream/iq-stream`. It is not a callback handler or middleware: nothing in the agent changes, and a slow or broken publisher cannot delay or fail the run.

This skill covers what the adapter adds. Configuring the client, the ticket, what keeps a run alive and the readers in the page belong to the core package: when the `iq-stream-integration` skill is available, read it too. It does not prescribe where the code goes: follow the application's conventions for routing, configuration, authentication and file layout, and treat the snippets as the shape of each call.

The README shipped with the installed adapter is the reference for its version: `node_modules/@iq-stream/iq-stream-langchain/README.md`, and the core's beside it. Online: https://github.com/iq-stream/iq-stream-js/tree/main/packages/iq-stream-langchain

## The flow

1. The page posts the user's message to a route of the backend.
2. The route mints a ticket, opens a publisher, starts `agent.stream()` and hands both to the adapter without awaiting it, then answers the page with the ticket.
3. The adapter turns each chunk of the run into frames, saves the answer through your callback, and closes the stream with `end` or `fail`.
4. The page reads the stream with the core's reader. After a reload it asks the backend for a new ticket for the run in flight.

## Before writing code

Read the application first; ask the user only what the code does not answer.

- **Where is the agent invoked, and how?** Find the `createAgent` agent or compiled graph and the call that runs it. `invoke()` publishes nothing: switch that call to `stream()`. A graph served by LangGraph Server (`langgraph-api`) is out of scope, because that server runs and streams the graph itself: tell the user.
- **What does the page render with?** This picks the entry point below.
- **Where does the backend run?** A long-lived server, serverless functions or a job queue: this decides what keeps the run alive.
- **How are users authenticated, and where are conversations stored?** The answer is saved from the adapter's callback, before the stream closes.
- **Is there an endpoint that streams the run as its HTTP response today?** It becomes the start route, or keeps its response and publishes too (see "Keeping an existing streaming endpoint").

## Choose the entry point

| Import | Publishes | The page reads it with |
| --- | --- | --- |
| `@iq-stream/iq-stream-langchain/ai-sdk` | AI SDK UI message chunks, converted by `toUIMessageStream` of `@ai-sdk/langchain` | `useChat` with `chatTransport` of `@iq-stream/iq-stream/ai-sdk` |
| `@iq-stream/iq-stream-langchain/protocol` | LangGraph protocol events, from `streamEvents(input, { version: 'v3' })` | `useStream` of `@langchain/react`, through an `AgentServerAdapter` the application writes |
| `@iq-stream/iq-stream-langchain` | any async iterable or `ReadableStream`, encoded by the application | `subscribe()` or `frames()` of `@iq-stream/iq-stream/client` |

Prefer `/ai-sdk` for a new chat interface, or when the page already uses `useChat`: the page side is ready-made. Use `/protocol` when the page is built on `useStream`; the browser side of that format is not shipped, so plan for writing the adapter (it opens the IQ stream with `frames()` and filters events by channel and namespace). Use the root entry when the page has a format of its own.

## 1. Install and configure

Install with the application's package manager: `@iq-stream/iq-stream` and `@iq-stream/iq-stream-langchain`, plus `@ai-sdk/langchain` (3 or later) and `ai` (7 or later) for `/ai-sdk`. Node 20.19 or later.

Configure one `IQClient` per process in server-only code. Without options it reads `IQ_STREAM_URL`, `IQ_STREAM_PUBLIC_URL`, `IQ_STREAM_APP_KEY` and `IQ_STREAM_APP_SECRET`; declare them as the application declares its configuration and ask the user for the values. The secret and the package root never reach the page.

```ts
import { IQClient } from '@iq-stream/iq-stream';

const iq = new IQClient();
```

## 2. The start route

With `/ai-sdk`, the route's work has this shape:

```ts
import { publishUIMessages, UI_STREAM_OPTIONS } from '@iq-stream/iq-stream-langchain/ai-sdk';
import { toBaseMessages } from '@ai-sdk/langchain';

const input = { messages: await toBaseMessages(uiMessages) };
const ticket = await iq.ticket();                        // a new stream id for every answer
const publisher = iq.publisher(ticket.streamId);
const controller = new AbortController();
remember(chatId, { streamId: ticket.streamId, controller });   // for the resume and stop routes

const stream = agent.stream(input, { ...UI_STREAM_OPTIONS, signal: controller.signal });
const publishing = publishUIMessages(stream, publisher, {
  onFinish: (state) => saveAnswer(chatId, state),        // awaited before the close line
  onError: (error) => log(error),
}).finally(() => forget(chatId));
// keep `publishing` alive (step 4), then answer the page with `ticket`
```

What to respect:

- **Spread `UI_STREAM_OPTIONS`** (`{ streamMode: ['values', 'messages', 'custom'] }`) into the call that opens the stream, and change nothing else of `streamMode`; `subgraphs: true` may be added. A single mode or no `streamMode` converts to an empty answer (`onError` receives a `StreamOptionsError`), and adding `'tools'` duplicates tool chunks.
- **Do not await the publishing in the route.** The page gets its ticket at once and reads while the run goes on.
- **Save in `onFinish`.** It receives the final graph state and is awaited before the close line, so a tab that arrives after the end finds the answer saved. It is not called for a failed or cancelled run.
- **The promise never rejects.** It resolves with `{ outcome, error?, frames }`. If the IQ-Stream server cannot be reached, the adapter keeps reading the run so that `onFinish` still saves.
- **Errors are masked.** Every error text sent to the page is `An error occurred.` and the real error goes to `onError`. `exposeErrors: true` publishes them as they are; do not set it without a reason.
- **A human-in-the-loop interrupt is not a failure.** The stream ends with a `tool-approval-request` chunk and `end`. The user's decision starts a new run, with a new ticket.
- **Oversized chunks are handled.** Long deltas are split; a tool input or output over the frame limit is replaced by a placeholder and reported to `onError`, while `onFinish` still receives the whole value.
- The stream id stays out of the graph's config: LangGraph does not need it.

With `/protocol`, call `publishProtocolEvents(agent.streamEvents(input, { version: 'v3' }), publisher, { channels, beforeClose, onError })`, and save the result in `beforeClose`. Leave `values` out of `channels` when the page does not need it: that event carries the whole state and can outgrow the frame limit. With the root entry, call `publishStream(stream, publisher, { encode, beforeClose })`. Both resolve like `publishUIMessages`.

## 3. Resume and stop

The page of a chat interface calls two more routes. Shape them like the application's routes, behind the same authorization.

- **Resume:** for the conversation's run in flight, `await iq.ticket(streamId)` with the stored id; otherwise an empty answer such as `204`.
- **Stop:** `controller.abort()` on the stored controller. The page gets the AI SDK's `abort` chunk and the stream closes with `fail` (`abortOutcome: 'end'` changes that, for an application that treats a stopped answer as final). Cancel only through the signal given to `agent.stream()`; never call `cancel()` on the stream the adapter reads.

`remember` and `forget` above keep `chat → { streamId, controller }`. A `Map` is enough for a single process. With several instances, keep the stream id in a shared store for resume, and route a stop to the instance that runs the agent, since the controller lives there.

## 4. Keep the run alive

The process that runs the graph must live as long as the run:

- **Long-lived server:** `void publishing` is enough.
- **Serverless:** hand `publishing` to the platform's `waitUntil` or its equivalent, or keep the existing streaming response (next section), which keeps the invocation alive by itself.
- **Job queue:** the route mints the ticket and enqueues the job with the stream id; the worker opens the publisher and runs the graph. Call `await iq.reserve(streamId)` in the route when the job may wait more than 30 seconds.

During a tool call the run emits nothing, and the core's keepalives hold the connection: never publish heartbeats.

## Keeping an existing streaming endpoint

An endpoint that already returns `createUIMessageStreamResponse()` can keep doing so and publish the same chunks, which adds resume without changing the page's first request. Tee the output of `toUIMessageStream`, send one branch as the response, and publish the other with `publishStream(branch.pipeThrough(uiMessageFrames({ maxFrameBytes: publisher.maxFrameBytes })), publisher, { encode: (frame) => frame, beforeClose })`, throwing from `beforeClose` when the run failed so that the stream closes with `fail`. The adapter's README has the full sample; error texts are not masked on this path.

## 5. The page

Nothing of the adapter runs in the browser. With `/ai-sdk`, the page uses `useChat` with `chatTransport` of `@iq-stream/iq-stream/ai-sdk`:

```ts
const transport = chatTransport({
  start: (request) => postToStartRoute(request),        // sends { id: request.chatId, messages: request.messages }, returns the ticket
  resume: ({ chatId }) => fetchRunInFlight(chatId),      // the ticket, or null
  stop: (ticket) => { void requestStop(ticket.streamId); },
});
const chat = useChat({ id: chatId, transport, resume: true });
```

Use the same major version of `ai` in the backend and the page: the chunks reach the chat as they were published. A tool call appears as a part of type `dynamic-tool`. For the other entry points, and for how the page handles a failed, cancelled or lost stream, see the core package.

## 6. Test

`publishUIMessages`, `publishProtocolEvents` and `publishStream` accept `RecordingPublisher` from `@iq-stream/iq-stream/testing` in place of a real publisher, which records the frames and the close outcome. Run those tests in a Node environment, not under jsdom. By hand: reload in the middle of an answer, stop one, and open a finished conversation.

## Checklist

- The agent runs through `stream()` with `UI_STREAM_OPTIONS` spread in (or `streamEvents` v3 for `/protocol`).
- The start route answers with a new ticket at once; the publishing promise is kept alive.
- The answer is saved in `onFinish` (or `beforeClose`).
- Cancel goes through the `AbortController` signal.
- Resume and stop routes exist when the page needs them, behind the application's authorization.
- The secret and the package root stay in server code; the page imports only the core's subpaths.
- Backend and page use the same major version of `ai`.
