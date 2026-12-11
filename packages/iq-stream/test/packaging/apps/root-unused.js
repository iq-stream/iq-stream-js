// A file shared by server and client: it imports the publisher, and the page never uses it.
import { IQClient } from '@iq-stream/iq-stream';
import { BUILD } from '@iq-stream/iq-stream/client';
globalThis.__iq = { BUILD };
