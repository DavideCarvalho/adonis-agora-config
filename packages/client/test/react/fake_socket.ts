import type { SocketChannelLike, SocketLike } from '../../src/react/index.js';

/** A socket double: `deliver` pushes an event to the subscribed channel listener. */
export function fakeSocket() {
  const state: {
    channels: string[];
    events: string[];
    connected: boolean;
    subscribed: boolean;
    unsubscribed: boolean;
    stopped: boolean;
    deliver: ((message: { version: number }) => void) | undefined;
    stateHandler: ((state: string) => void) | undefined;
  } = {
    channels: [],
    events: [],
    connected: false,
    subscribed: false,
    unsubscribed: false,
    stopped: false,
    deliver: undefined,
    stateHandler: undefined,
  };
  const socket: SocketLike = {
    async connect() {
      state.connected = true;
    },
    disconnect() {
      state.connected = false;
    },
    channel(name: string): SocketChannelLike {
      state.channels.push(name);
      return {
        listen(event: string, handler: (data: unknown) => void) {
          state.events.push(event);
          state.deliver = handler as never;
        },
        async subscribe() {
          state.subscribed = true;
        },
        async unsubscribe() {
          state.unsubscribed = true;
        },
        stopListening() {
          state.stopped = true;
        },
      };
    },
    onStateChange(handler: (state: string) => void) {
      state.stateHandler = handler;
      return () => {
        state.stateHandler = undefined;
      };
    },
  };
  return { socket, state };
}
