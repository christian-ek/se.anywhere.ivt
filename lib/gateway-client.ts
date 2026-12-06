import type { EventEmitter } from 'events';
import type { Credentials } from './credentials';

/* eslint-disable @typescript-eslint/no-require-imports */
// Untyped CommonJS dependencies; the shapes we rely on are declared below.
const HTTPParser: { parseResponse(text: string): HttpResponse } = require('http-string-parser');
const { Stanza }: { Stanza: StanzaConstructor } = require('node-xmpp-client');
// bosch-xmpp is a git submodule we don't edit.
const { IVTClient }: { IVTClient: (opts: BoschClientOptions) => BoschClient } = require('./bosch-xmpp');
/* eslint-enable @typescript-eslint/no-require-imports */

const CONNECT_TIMEOUT_MS = 30000;
const REQUEST_TIMEOUT_MS = 10000;
const ATTEMPTS_PER_REQUEST = 2;

// --- Shapes of the untyped libraries -------------------------------------

interface HttpResponse {
  // Missing when the body has no HTTP status line.
  statusCode?: string;
  statusMessage?: string;
  body: string;
  headers: Record<string, string>;
  data?: GatewayValue;
  decodeError?: unknown;
}

interface XmlElement {
  attrs: Record<string, string | undefined>;
  is(name: string, xmlns?: string): boolean;
  getChild(name: string, xmlns?: string): XmlElement | undefined;
  getText(): string;
  root(): XmlElement;
  c(name: string, attrs?: Record<string, string>): XmlElement;
  t(text: string): XmlElement;
  up(): XmlElement;
}

type StanzaConstructor = new (name: string, attrs: Record<string, string | undefined>) => XmlElement;

interface XmppConnection extends EventEmitter {
  send(stanza: XmlElement | string): void;
}

interface BoschClientOptions {
  serialNumber: string;
  accessKey: string;
  password: string;
}

interface BoschClient {
  client: XmppConnection;
  jid: string;
  seqno: number;
  USERAGENT: string;
  LINE_SEPARATOR: string;
  queue: { add<T>(task: () => Promise<T>): Promise<T> };
  connect(): Promise<unknown>;
  end(): void;
  ping(): void;
  on(event: string, listener: (...args: never[]) => void): unknown;
  buildMessage(body: string): string;
  encrypt(data: string): string;
  decrypt(data: string): string;
}

// --- Public API -----------------------------------------------------------

/** A decoded JSON reply from the gateway, e.g. `{ id, type, value, minValue, maxValue }`. */
export interface GatewayValue {
  id?: string;
  type?: string;
  value?: unknown;
  values?: unknown;
  interval?: string;
  minValue?: number;
  maxValue?: number;
  recording?: Array<{ y: number; c: number } | null>;
  [key: string]: unknown;
}

export interface GatewayClient {
  get(uri: string): Promise<GatewayValue>;
  put(uri: string, data: unknown): Promise<{ status: 'ok' }>;
  end(): void;
}

/** A non-2xx HTTP reply from the gateway. */
export class GatewayHttpError extends Error {
  public readonly statusCode: string;
  public readonly statusMessage: string;

  constructor(statusCode: string | undefined, statusMessage: string | undefined) {
    super(statusMessage ? `HTTP_${statusMessage.toUpperCase().replace(/\s+/g, '_')}` : 'INVALID_RESPONSE');
    this.statusCode = statusCode ?? '';
    this.statusMessage = statusMessage ?? '';
    this.name = 'GatewayHttpError';
  }
}

function decodeBody(client: BoschClient, response: HttpResponse): GatewayValue | undefined {
  const text = client.decrypt(response.body).replace(/\0*$/g, '');
  return text ? JSON.parse(text) : undefined;
}

/**
 * Whether a decoded GET reply belongs to the request for `uri`. Reply ids
 * sometimes include the request's query (`...?interval=2026-10-05`) and
 * sometimes not, so compare the path and the separate `interval` field.
 */
export function isReplyFor(data: GatewayValue | undefined, uri: string): boolean {
  if (data?.id === undefined) return true;
  const [path, query = ''] = uri.split('?');
  if (data.id.split('?')[0] !== path) return false;
  const interval = /(?:^|&)interval=([^&]*)/.exec(query)?.[1];
  return !interval || data.interval === undefined || data.interval === interval;
}

function sendAndWait(
  client: BoschClient,
  message: string,
  isReplyToThis: (response: HttpResponse) => boolean,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const xmpp = client.client;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      xmpp.removeListener('stanza', onStanza);
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      xmpp.removeListener('error', onError);
    };

    const onError = (err: unknown) => {
      cleanup();
      reject(err);
    };

    const onStanza = (stanza: XmlElement) => {
      if (!stanza.is('message') || stanza.attrs.to !== client.jid) return;
      if (stanza.attrs.type === 'error') {
        cleanup();
        reject(Object.assign(new Error('ERROR_RESPONSE'), { data: stanza.root() }));
        return;
      }
      let response: HttpResponse;
      try {
        const body = stanza.root().getChild('body');
        if (!body) throw new Error('No body');
        response = HTTPParser.parseResponse(body.getText().replace(/\n/g, '\r\n'));
      } catch {
        cleanup();
        reject(new Error('RESPONSE_PARSE_ERROR'));
        return;
      }
      if (!isReplyToThis(response)) return;
      cleanup();
      resolve(response);
    };

    timer = setTimeout(() => {
      cleanup();
      reject(new Error('REQUEST_TIMEOUT'));
    }, REQUEST_TIMEOUT_MS);

    xmpp.on('stanza', onStanza);
    xmpp.on('error', onError);
    xmpp.send(message);
  });
}

/**
 * The Bosch server periodically sends iq queries (seen: jabber:iq:version).
 * XMPP requires every iq "get" to be answered; the official clients do.
 */
function answerServerQuery(client: BoschClient, stanza: XmlElement) {
  if (!stanza.is('iq') || stanza.attrs.type !== 'get') return;

  const reply = new Stanza('iq', { type: 'result', id: stanza.attrs.id, to: stanza.attrs.from });
  const query = stanza.getChild('query');
  if (query?.attrs.xmlns === 'jabber:iq:version') {
    reply
      .c('query', { xmlns: 'jabber:iq:version' })
      .c('name')
      .t(client.USERAGENT)
      .up()
      .c('version')
      .t('1.0');
  } else if (!stanza.getChild('ping', 'urn:xmpp:ping')) {
    reply.attrs.type = 'error';
    reply
      .c('error', { type: 'cancel' })
      .c('service-unavailable', { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' });
  }
  client.client.send(reply);
}

/**
 * Wraps the bosch-xmpp IVTClient with stricter request/response matching.
 * The library resolves a request with whichever reply arrives next, so a reply
 * that shows up after its request timed out is handed to the following
 * request. Here every 200 GET reply must belong to the endpoint that was asked
 * for (see isReplyFor), and anything else is ignored.
 */
export async function createGatewayClient(
  credentials: Credentials,
  { onError }: { onError: (err: Error) => void },
): Promise<GatewayClient> {
  const client = IVTClient({
    serialNumber: credentials.serial,
    accessKey: credentials.key,
    password: credentials.password,
  });

  client.on('stanza', (stanza: XmlElement) => answerServerQuery(client, stanza));

  // The library's ping() reschedules itself forever, even after end(), which
  // keeps every replaced client alive. Stop it once the client has ended.
  let ended = false;
  const { ping, end } = client;
  client.ping = function stoppablePing(this: BoschClient) {
    if (!ended) ping.call(this);
  };
  client.end = function endClient(this: BoschClient) {
    ended = true;
    end.call(this);
  };

  const request = (message: string, isReplyToThis: (response: HttpResponse) => boolean) => {
    return client.queue.add(async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await sendAndWait(client, message, isReplyToThis);
        } catch (err) {
          if ((err as Error).message !== 'REQUEST_TIMEOUT' || attempt >= ATTEMPTS_PER_REQUEST) throw err;
        }
      }
    });
  };

  const get = async (uri: string): Promise<GatewayValue> => {
    const message = client.buildMessage([
      `GET ${uri} HTTP/1.1`,
      `User-Agent: ${client.USERAGENT}`,
      `Seq-No: ${client.seqno++}`,
      '\n\n',
    ].join(client.LINE_SEPARATOR));

    const response = await request(message, (reply) => {
      if (reply.statusCode === '204') return false; // a late PUT acknowledgement
      if (reply.statusCode !== '200') return true;
      try {
        reply.data = decodeBody(client, reply);
      } catch (err) {
        reply.decodeError = err; // e.g. wrong password: body decrypts to garbage
        return true;
      }
      return isReplyFor(reply.data, uri);
    });
    if (response.statusCode !== '200') throw new GatewayHttpError(response.statusCode, response.statusMessage);
    if (response.decodeError) throw response.decodeError;
    return response.data ?? {};
  };

  // The IVT gateway expects blank lines between headers, like GET requests do.
  const put = async (uri: string, data: unknown): Promise<{ status: 'ok' }> => {
    const encrypted = client.encrypt(typeof data === 'string' ? data : JSON.stringify(data));
    const message = client.buildMessage([
      `PUT ${uri} HTTP/1.1`,
      `User-Agent: ${client.USERAGENT}`,
      'Content-Type: application/json',
      `Content-Length: ${encrypted.length}`,
      `Seq-No: ${client.seqno++}`,
      '',
      encrypted,
    ].join(client.LINE_SEPARATOR));

    const response = await request(message, (reply) => {
      if (reply.statusCode !== '200') return true;
      try {
        return decodeBody(client, reply)?.id === undefined; // a late GET reply carries an id
      } catch {
        return true;
      }
    });
    if (Number(response.statusCode || 500) >= 300) {
      throw new GatewayHttpError(response.statusCode, response.statusMessage);
    }
    return { status: 'ok' };
  };

  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.connect(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Connection timed out')), CONNECT_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    // No 'error' listener may be attached here; ending can still emit one.
    client.on('error', () => {});
    client.end();
    throw err;
  } finally {
    clearTimeout(timer);
  }
  // connect() strips all 'error' listeners once online, so attach ours
  // afterwards; an 'error' event without a listener would crash the app.
  client.on('error', onError);

  return { get, put, end: () => client.end() };
}

/**
 * Logs in with `credentials` and reads the firmware version to prove the
 * password decrypts replies. Resolves with a connected client on success.
 */
export async function connectAndVerify(
  credentials: Credentials,
  { onError }: { onError: (err: Error) => void },
): Promise<GatewayClient> {
  const client = await createGatewayClient(credentials, { onError });
  try {
    await client.get('/gateway/versionFirmware');
    return client;
  } catch (err) {
    client.end();
    throw err;
  }
}
