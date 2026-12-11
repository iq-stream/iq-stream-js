---
name: iq-stream-mastra-integration
description: Wires @iq-stream/iq-stream-mastra into an application built with Mastra, so that an agent's answer (or a workflow's or network's run) is published to an IQ-Stream server and the browser reads it over Server-Sent Events with useChat or an AG-UI front end, resuming after reloads and dropped connections. Covers choosing between the ready-made chat route on Mastra's server, publishChat in the application's own route handlers, publishToIQ for a run the code starts itself, and publishAgUi; the AI SDK version setting, saving the answer, cancellation, tool approvals and the page's transport. Use when the user asks to add IQ-Stream, or resumable or background streaming of an agent's answer, to a Mastra application.
---

# Integrating IQ-Stream with Mastra

`@iq-stream/iq-stream-mastra` publishes a Mastra run to an IQ-Stream server through the publisher of `@iq-stream/iq-stream`. It converts the run with `@mastra/ai-sdk` into the Vercel AI SDK's UI message chunks, so the page is `useChat`, unchanged, with the transport of `@iq-stream/iq-stream/ai-sdk`. AG-UI is supported too.

This skill covers what the adapter adds. Configuring the client, the ticket and the readers in the page belong to the core package: when the `iq-stream-integration` skill is available, read it too. It does not prescribe where the code goes: follow the application's conventions for its Mastra instance, routing, authentication and file layout, and treat the snippets as the shape of each call.

The README shipped with the installed adapter is the reference for its version: `node_modules/@iq-stream/iq-stream-mastra/README.md`, and the core's beside it. Online: https://github.com/iq-stream/iq-stream-js/tree/main/packages/iq-stream-mastra

## The flow

1. The page posts the `useChat` request body to a route.
2. The route starts the agent and answers at once with a ticket: `{ streamId, token, url, expiresAt, runId }`.
3. The adapter reads the run in the background, publishes one frame per chunk, and closes the stream with `end` or `fail` from what the chunks say.
4. The page reads the stream with `chatTransport`. After a reload it asks the reconnect route for a new ticket for the run in flight.

## Before writing code

Read the application first; ask the user only what the code does not answer.

- **Who serves HTTP?** Mastra's own server (`new Mastra({ server: … })`, run by `mastra dev` or `mastra build`), or the application's framework (Next.js route handlers, Express, Hono, …) calling into a `Mastra` instance.
- **What starts the run?** A `useChat` body handed to the agent, or code of the application that calls `agent.stream()`, a workflow's `run.stream()` or an agent network.
- **What does the page render with?** `useChat`, and which major version of `ai` it uses; or an AG-UI front end such as CopilotKit.
- **Does the agent have memory?** Mastra memory saves the turn by itself; an agent without it needs the answer saved by the application.
- **Where does it run?** One long-lived process, several instances, or serverless functions.
- Mastra itself needs Node 22.13 or later, and so does the adapter.

## Choose the entry point

| The application | Use |
| --- | --- |
| Serves the chat through Mastra's server | `iqChatRoute`: three routes (start, abort, reconnect) for `server.apiRoutes` |
| Has route handlers of its own | `publishChat`, in the handler that receives the `useChat` body |
| Starts the run in its own code | `publishToIQ(output, …)`, with what `agent.stream()` (or a workflow or network) returned |
| Has an AG-UI front end | `publishAgUi(agent.run(input), …)` with a `MastraAgent` of `@ag-ui/mastra` |
| Needs a stream of its own | `pipeToIQ(stream, publisher, { classify })`, the loop the others are built on |

`publishChat`, `publishToIQ` and `publishAgUi` resolve as soon as the run has started and the ticket exists, with `{ ticket, done, abort }`: the ticket goes to the page, `done` resolves when the stream is closed and never rejects, and `abort()` cancels a run the adapter started. `pipeToIQ` takes a publisher the code opened itself and resolves when the stream is closed.

## 1. Install and configure

Install with the application's package manager: `@iq-stream/iq-stream`, `@iq-stream/iq-stream-mastra` and `@mastra/ai-sdk`, plus `@ag-ui/mastra` for AG-UI. The adapter supports `@mastra/core` and `@mastra/ai-sdk` of the 1.x line; check the versions it declares against the application's.

Configure one `IQClient` per process in server-only code. Without options it reads `IQ_STREAM_URL`, `IQ_STREAM_PUBLIC_URL`, `IQ_STREAM_APP_KEY` and `IQ_STREAM_APP_SECRET`; declare them as the application declares its configuration and ask the user for the values. The secret and the package root never reach the page.

```ts
import { IQClient } from '@iq-stream/iq-stream';

const iq = new IQClient();
```

**Set `version` to the major version of `ai` in the page** (`'v5'`, `'v6'` or `'v7'`) on every call that converts to UI message chunks. The default is `'v5'`, as in `@mastra/ai-sdk`, and a mismatch breaks the chat in the page.

## 2. Publish the run

**On Mastra's server**, register the routes where the application configures its server:

```ts
import { iqChatRoute } from '@iq-stream/iq-stream-mastra';

new Mastra({
  // …the application's agents and settings
  server: { apiRoutes: [...existingRoutes, ...iqChatRoute({ path: '/iq/chat/:agentId', iq, version: 'v6' })] },
});
```

This registers `POST <path>` (answers the ticket), `POST <path>/abort` (body `{ streamId }`) and `GET <path>/:chatId/stream` (a ticket for the run in flight, or `204`). The routes go through Mastra's authentication like any registered route: keep them there, because a ticket is as good as the answer. When the authentication puts a resource id into the request context, the reconnect route answers a chat only to the user who started it. A path without `:agentId` needs `agent: '<agentId>'`.

**In the application's own handler**, with a `Mastra` instance:

```ts
import { publishChat } from '@iq-stream/iq-stream-mastra';

const run = await publishChat({ iq, mastra, agentId, params: useChatBody, version: 'v6', waitUntil });
// answer the request with run.ticket
```

Pass the `useChat` body as `params` unchanged: it reads `id`, `messages`, `trigger` and `messageId` from it, and other fields reach the agent as execution options. The run gets its own run id and abort signal, not the request's, because the request ends with the ticket and the run must not. `publishChat` provides no resume or stop route; step 3 covers them.

**For a run the code starts itself:**

```ts
import { publishToIQ } from '@iq-stream/iq-stream-mastra';

const output = await agent.stream(input, options);
const run = await publishToIQ(output, { iq, version: 'v6' });
// run.ticket to the page; the code may keep reading output as well
```

What to respect, whichever entry point:

- **Keep the run alive.** On a long-lived server nothing more is needed. On serverless, pass the platform's `waitUntil` option. With a job that another process runs, the route mints the ticket and passes its `streamId` to the worker's publish call; call `await iq.reserve(streamId)` in the route when the job may wait more than 30 seconds before it starts.
- **Save the answer before the close.** With Mastra memory nothing is needed: Mastra saves the turn before the stream ends. **Without memory, save it in the run's `onFinish` option**, which Mastra awaits at the same point. A tab that arrives after the close loads the answer from the application.
- **Errors are masked.** The page receives `An error occurred.` instead of the serialized error, stack and paths included, unless an `onError` (for `publishToIQ`, `ui.onError`) returns another text. Do not return the raw error.
- **Large chunks are replaced.** A chunk over the 64 KiB frame limit becomes a transient `data-iq-omitted` part. The page can show a placeholder from `useChat`'s `onData` and load the value from the application. `oversize` changes the policy.
- **Publishing never breaks the run.** When the server cannot be reached, the adapter keeps reading the run to its end; `done` resolves with `outcome: 'fail'` and `onResult` receives the same.
- **No heartbeats.** While a tool runs, the core's keepalives hold the connection.

## 3. Resume, stop and tool approvals

- With `iqChatRoute`, the abort and reconnect routes exist. The reconnect route keeps `chat → stream` in `mastra.serverCache`, which is in memory by default: with several instances, give Mastra a shared cache. The abort route reaches only runs of its own process; with several instances, call Mastra's `POST /api/agents/:agentId/runs/:runId/abort` with the ticket's `runId`.
- With the other entry points, the application writes both routes, behind its authorization: resume answers `await iq.ticket(streamId)` for the conversation's run in flight, or an empty answer such as `204`; stop calls the stored `run.abort()`. Keep `chat → { streamId, run }` from the start of a run to `done`, in memory for one process or in a shared store for several.
- A cancelled run sends an `abort` chunk and closes with `fail` (`closeOnCancel: 'end'` changes that).
- **A tool approval or a suspended tool ends the leg** with `end`: the frames show the approval card, and the user's answer is a new request, with a new ticket and stream, under the same `runId`. An AI SDK 6 or 7 page sends its messages again with the approval on the tool part; give `useChat` `sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses` from `ai`. An AI SDK 5 page sends `resumeData` with the ticket's `runId`.

## 4. The page

Nothing of the adapter runs in the browser. The page uses `useChat` with `chatTransport` of `@iq-stream/iq-stream/ai-sdk`, pointed at the routes above:

```ts
const transport = chatTransport({
  start: (request) => postToStartRoute(request),         // sends { id: chatId, messages, trigger, messageId } as useChat gives them; returns the ticket
  resume: ({ chatId }) => fetchRunInFlight(chatId),       // GET <path>/:chatId/stream: the ticket, or null on 204
  stop: (ticket) => { void requestStop(ticket.streamId); },   // POST <path>/abort with { streamId }
});
const chat = useChat({ id: chatId, transport, resume: true });
```

The `id` in the body is what the reconnect route finds the run by. When the start route answers an error status, make `start` throw so that `useChat` shows it. For AG-UI, the page reads with `StreamAgent` of `@iq-stream/iq-stream/ag-ui`, whose `start` returns the ticket from `publishAgUi` and whose `stop` cancels the run. For how the page handles a failed, cancelled or lost stream, see the core package.

## 5. Test

Run the publish functions against a real IQ-Stream server, or give `pipeToIQ` a `RecordingPublisher` from `@iq-stream/iq-stream/testing`, which records frames and the close outcome. Use a Node test environment, not jsdom. By hand: reload in the middle of an answer, stop one, answer a tool approval, and open a finished conversation.

## Checklist

- `version` matches the major version of `ai` in the page.
- The routes that hand out tickets are behind authentication (Mastra's, or the application's).
- The answer is saved before the close: Mastra memory, or the run's `onFinish`.
- The run outlives the request: a long-lived process, or `waitUntil`.
- Resume and stop work for the deployment: shared `serverCache` and Mastra's abort endpoint with several instances, or the application's own routes.
- Tool approvals start a new request from the page.
- The secret and the package root stay in server code; the page imports only the core's subpaths.
