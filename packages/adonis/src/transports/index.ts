export {
  type DurableControlPlaneLike,
  type DurableTransportConfig,
  durableTransport,
} from './durable.js';
export { type HttpTransportConfig, httpTransport } from './http.js';
export {
  CONFIG_CHANGED_EVENT,
  type ConfigChangedPayload,
  changedVersionOf,
  configChangedPayload,
  configChannelName,
  encodeChannelPart,
} from './realtime.js';
export { type RedisTransportConfig, redisTransport } from './redis.js';
export {
  type BaseChannelModule,
  type ChannelRouterLike,
  type SocketClientChannelLike,
  type SocketClientLike,
  type SocketClientOptions,
  type SocketServiceLike,
  type SocketTransportConfig,
  socketTransport,
} from './socket.js';
export {
  subscribeTransmit,
  type TransmitClientLike,
  type TransmitServiceLike,
  type TransmitServiceModule,
  type TransmitSubscribe,
  type TransmitSubscribeOptions,
  type TransmitTransportConfig,
  transmitTransport,
} from './transmit.js';
export type {
  ConfigTransport,
  ConfigTransportContext,
  ConfigTransportFactory,
  ConfigTransportWatchContext,
} from './types.js';

import { durableTransport } from './durable.js';
import { httpTransport } from './http.js';
import { redisTransport } from './redis.js';
import { socketTransport } from './socket.js';
import { transmitTransport } from './transmit.js';

/**
 * The transport namespace: pick how a tenant watches the control plane. `http` is the default
 * (HTTP polling, with native SSE opt-in via `tenant.stream: true`); `redis`, `durable`, `transmit`
 * and `socket` add a push watch channel. Browsers and the console always use the control plane's
 * HTTP API.
 */
export const transports = {
  http: httpTransport,
  redis: redisTransport,
  durable: durableTransport,
  transmit: transmitTransport,
  socket: socketTransport,
};
