import { api } from '@replit/protocol';
import { Channel } from './channel';
import {
  getWebSocketClass,
  defaultGetNextRetryDelay,
  getConnectionStr,
  getRedirectURL,
} from './util/helpers';
import { EIOCompat } from './util/EIOCompat';
import {
  FetchConnectionMetadataError,
  ConnectionState,
  FetchConnectionMetadataResult,
  CloseCode,
  ClientCloseReason,
  ChannelRequestPriority,
} from './types';
import type {
  ConnectOptions,
  GovalMetadata,
  OpenChannelCb,
  ChannelOptions,
  DebugLog,
  OpenOptions,
} from './types';
import CrosisError from './util/CrosisError';

// Maximum amount of retries before connecting back to the
// redirect initiator (only effective after a redirect)
const MAX_RETRY_COUNT = 10;

// A connection that drops sooner than this after connecting counts as unstable,
// and the reconnect is delayed with the same backoff as failed connect attempts.
const STABLE_CONNECTION_MS = 10000;

type ChannelRequest<Ctx> =
  | {
      options: ChannelOptions<Ctx>;
      openChannelCb: OpenChannelCb<Ctx>;
      isOpen: true;
      closeRequested: boolean;
      channelId: number;
      cleanupCb: ReturnType<OpenChannelCb<Ctx>>;
      priority: ChannelRequestPriority;
    }
  | {
      options: ChannelOptions<Ctx>;
      openChannelCb: OpenChannelCb<Ctx>;
      isOpen: false;
      closeRequested: boolean;
      channelId: null;
      cleanupCb: null;
      priority: ChannelRequestPriority;
    };

export function sortByPriority<R extends { priority: ChannelRequestPriority }>(a: R, b: R) {
  return a.priority - b.priority;
}

export class Client<Ctx = null> {
  /**
   * Indicates the current state of the connection with the container.
   * This will only be DISCONNECTED if `open` has not been called
   * or the client closed permanently. Otherwise it'll be
   * CONNECTED or CONNECTING
   */
  private connectionState: ConnectionState;

  /**
   * A list of listeners for connection state changes.
   *
   * @hidden
   */
  private connectionStateChangeFuncs: Array<(state: ConnectionState) => void>;

  /**
   * The websocket used for communication with the container.
   *
   * @hidden
   */
  private ws: WebSocket | null;

  /**
   * Supplied to us as the first argument when calling `client.open`.
   * The most important option is the connection metadata getter
   *
   * @hidden
   */
  private connectOptions: ConnectOptions<Ctx> | null;

  /**
   * Supplied to us as the second argument when calling `client.open`.
   * Any time we connect we will call this callback with the control channel.
   * If we disconnect before ever connecting and we won't retry;
   * i.e. user called `client.close` or an unrecoverable error occurred,
   * we will call this function with an error.
   * This has the same api as the second argument to openChannel.
   *
   * @hidden
   */
  private chan0Cb: OpenChannelCb<Ctx> | null;

  /**
   * This is the return value from chan0Cb. This will be null as long as we
   * haven't connected. Once connected, we call this anytime a connection ends
   * it will be passed a `willReconnect` boolean indicating whether we're reconnecting or
   * not, depending on the closure reason
   *
   * @hidden
   */
  private chan0CleanupCb: ReturnType<OpenChannelCb<Ctx>> | null;

  /**
   * Anytime `openChannel` is called, we throw the request in here. This is used to maintain
   * the `openChannel` calls across reconnects and use to orchestrate channel opening and closing
   *
   * @hidden
   */
  private channelRequests: Array<ChannelRequest<Ctx>>;

  /**
   * This is purely for optimization reasons, we don't wanna look through the channelRequests
   * array to find the channel every time. Instead we pull it out quickly from this map.
   * Any channel here (except for channel 0) should have a corresponding `channelRequest`
   * and the request should be in an `isOpen` true state with a corresponding channel id
   *
   * @hidden
   */
  private channels: {
    [id: number]: Channel;
  };

  /**
   * Listeners to be called for breadcrumbs and other debug reasons
   *
   * @hidden
   */
  private debugFuncs: Array<(log: DebugLog<Ctx>) => void>;

  /**
   * Listeners to be called for BootStatus messages
   *
   * @hidden
   */
  private bootStatusFuncs: Array<(cmd: api.BootStatus) => void>;

  /**
   * A function supplied to us by the user of the client. Will be called
   * any time we have an unrecoverable error, usually an invariance
   *
   * @hidden
   */
  private userUnrecoverableErrorHandler: ((e: CrosisError) => void) | null;

  /**
   * The connection might require multiple retries to be established.
   * Anytime we need to retry, we should also add an incremental backoff,
   * we do that using `setTimeout`. When the client closes before our
   * retry is initiated, we clear this timeout.
   *
   * @hidden
   */
  private retryTimeoutId: ReturnType<typeof setTimeout> | null;

  /**
   * Users can provide a timeout for how long the client should
   * wait for a successful connection to the server. When the client
   * closes while we're waiting for the timeout, we clear this
   * timeout.
   *
   * @hidden
   */
  private connectTimeoutId: ReturnType<typeof setTimeout> | null;

  /**
   * When the current websocket connected, or null while not connected.
   *
   * @hidden
   */
  private connectedAt: number | null;

  /**
   * How many connections in a row dropped within `STABLE_CONNECTION_MS`.
   * Used as the retry number for the reconnect backoff.
   *
   * @hidden
   */
  private unstableConnectionCount: number;

  /**
   * Abort controller is used so that when the user calls client.close while
   * we're fetching connection metadata, we can be sure that we don't have a
   * `connect` call lingering around waiting for connection metadata and
   * eventually continue on as if we still want to connect
   *
   * A map from an id to an abort controller so that we can cancel the
   * connection metadata fetch if the user calls `client.close` and `client.open`
   * in quick succession during a fetch.
   *
   * @hidden
   */
  private fetchTokenAbortControllers: Map<number, AbortController | null>;

  /**
   * Was the client destroyed? A destroyed client is a client that cannot
   * be used ever again.
   *
   * @hidden
   */
  private destroyed: boolean;

  /**
   * The metadata for the current connection.
   *
   * @hidden
   */
  private connectionMetadata: GovalMetadata | null;

  /**
   * URL of the origin of the previous redirect message.
   * This is used to restore the connection in case we get a failure after a redirect.
   * Example:
   * In case we get a redirect message from server 1 pointing us to server 2,
   * and then connection to server 2 fails, we try to reconnect to server 1.
   * This is used in cases where a server provides load balancing through redirect
   * messages.
   */
  private redirectInitiatorURL: string | null;

  private connectionId: number;

  /**
   * @typeParam Ctx  context, passed to various callbacks, specified when calling {@link Client.open | open}
   */
  constructor() {
    this.ws = null;
    this.channels = {};
    this.connectOptions = null;
    this.chan0Cb = null;
    this.chan0CleanupCb = null;
    this.connectionState = ConnectionState.DISCONNECTED;
    this.connectionStateChangeFuncs = [];
    this.debugFuncs = [];
    this.bootStatusFuncs = [];
    this.userUnrecoverableErrorHandler = null;
    this.channelRequests = [];
    this.retryTimeoutId = null;
    this.connectTimeoutId = null;
    this.connectedAt = null;
    this.unstableConnectionCount = 0;
    this.fetchTokenAbortControllers = new Map();
    this.destroyed = false;
    this.connectionMetadata = null;
    this.redirectInitiatorURL = null;
    this.connectionId = 0;

    this.debug({ type: 'breadcrumb', message: 'constructor' });
  }

  /**
   * Starts connecting to the server and and opens channel 0
   *
   * See https://protodoc.turbio.repl.co/protov2 from more protocol specific info.
   *
   * Every client connected automatically "has" {@link Channel | channel} 0 listen to global events.
   * Any time the client connects it will call callback with channel 0 so you can use it.
   * Please refrain from using channel 0 to open channels and use [[Client.openChannel]] instead.
   *
   * This function follows similar semantics to [[Client.openChannel]]. The only
   * difference is the first parameter which specifies options around the connection
   * in addition to a context that is passed to various callbacks. It also does not
   * return a close function, instead you can use [[Client.close]].
   *
   * Usage:
   * ```typescript
   * client.open({ context, fetchConnectionMetadata }, function onOpen({
   *   channel,
   *   context,
   * }) {
   *   if (!channel) {
   *     // Closed before ever connecting. Due to `client.close` being called
   *     // or an unrecoverable, that can be handled by setting `client.setUnrecoverableError`
   *     return;
   *   }
   *
   *   //  The client is now connected (or reconnected in the event that it encountered an unexpected disconnect)
   *   // `channel` here is channel0 (more info at http://protodoc.turbio.repl.co/protov2)
   *   // - send commands using `channel.send`
   *   // - listen for commands using `channel.onCommand(cmd => ...)`
   *
   *   return function cleanup({ willReconnect }) {
   *     // The client was closed and might reconnect if it was closed unexpectedly
   *   };
   * });
   * ```
   */
  public open = (options: OpenOptions<Ctx>, cb: OpenChannelCb<Ctx>): void => {
    if (this.chan0Cb) {
      const error = new CrosisError('You must call `close` before opening the client again');
      this.onUnrecoverableError(error);

      // throw to stop the execution of the caller
      throw error;
    }

    if (this.destroyed) {
      const error = new CrosisError('Client has been destroyed and cannot be re-used');
      this.onUnrecoverableError(error);

      // throw to stop the execution of the caller
      throw error;
    }

    this.connectionId++;

    this.connectOptions = {
      timeout: 10000,
      reuseConnectionMetadata: false,
      getNextRetryDelayMs: defaultGetNextRetryDelay,
      ...options,
    };

    this.debug({
      type: 'breadcrumb',
      message: 'status:open',
    });

    this.chan0Cb = cb;
    this.unstableConnectionCount = 0;
    this.connect({ tryCount: 0, websocketFailureCount: 0, connectionId: this.connectionId });
  };

  /**
   *
   * Opens a {@link Channel | channel} for a [service](https://protodoc.turbio.repl.co/services)
   * and returns a function to close the channel.
   *
   * Read [opening channels](https://protodoc.turbio.repl.co/protov2#opening-channels)
   * section in the protocol documentation for protocol specific information.
   *
   * When the client connects, and the channel opens, the open callback is called with the channel.
   * As you should already know, you can use the channel to {@link Channel.send | send commands}
   * and {@link Channel.onCommand | listen on incoming commands}. Once the client disconnects
   * the channel is closed and is rendered un-usable (using it will throw an error) and you must
   * wait for a new channel to be passed to the callback upon reconnection.
   *
   * The channel will keep reopening upon client reconnects so long as you don't call the close
   * channel function.
   *
   * You can return an optional clean up function from the open callback to be used as a signal
   * for the channel closing, regardless of whether it is going to reconnect or not. The cleanup
   * function will be called with [[ChannelCloseReason]] which contains some useful information
   * about reconnection and why we closed.
   *
   * If [[Client.close]] is called, it will close all channels and they won't reconnect. However,
   * if you [[Client.open]] again in the future, all previously opened channels will re-open, unless
   * the returned close channel function was called. [[Client.destroy]] will free up all `openChannel`
   * calls but the client is unusable going forward.
   *
   * @param options  Options for the channel
   * @param cb  The open callback
   *
   * @returns A function to close the channel
   *
   * Usage:
   * ```typescript
   * // See docs for exec service here https://protodoc.turbio.repl.co/services#exec
   * const closeChannel = client.openChannel({ service: 'exec' }, function open({
   *   channel,
   *   context,
   * }) {
   *   channel.onCommand((cmd) => {
   *     if (cmd.output) {
   *       terminal.write(cmd.output);
   *     }
   *   });
   *
   *   const intervalId = setInterval(() => {
   *     channel.send({
   *       exec: { args: ['echo', 'hello', context.user.name] }
   *       blocking: true,
   *     });
   *   }, 100);
   *
   *   return function cleanup() {
   *     clearInterval(intervalId);
   *   };
   * });
   *```
   */
  public openChannel = (options: ChannelOptions<Ctx>, cb: OpenChannelCb<Ctx>): (() => void) => {
    const sameNameChanRequests = options.name
      ? this.channelRequests.filter((cr) => cr.options.name === options.name)
      : [];

    if (sameNameChanRequests.some((cr) => !cr.closeRequested)) {
      // The protocol forbids opening a channel with the same name, so we're gonna prevent that early
      // so that we can give the caller a good stack trace to work with.
      // If the channel is queued for closure or is closing then we allow it.
      const error = new CrosisError(`Channel with name ${options.name} already opened`);
      this.onUnrecoverableError(error);

      // throw to stop the execution of the caller
      throw error;
    }

    if (this.destroyed) {
      const error = new CrosisError('Client has been destroyed and is unusable');
      this.onUnrecoverableError(error);

      // throw to stop the execution of the caller
      throw error;
    }

    const channelRequest: ChannelRequest<Ctx> = {
      options,
      openChannelCb: cb,
      isOpen: false,
      channelId: null,
      cleanupCb: null,
      closeRequested: false,
      priority: options.priority ?? ChannelRequestPriority.Medium,
    };

    this.channelRequests.push(channelRequest);
    this.channelRequests.sort(sortByPriority);

    if (this.getConnectionState() === ConnectionState.CONNECTED && !sameNameChanRequests.length) {
      // If we're not connected, then the request to open will go out once we're connected.
      // If there are channels with the same name then this request is queued after the other
      // channel(s) with the same name is done closing
      this.requestOpenChannel(channelRequest);
    } else {
      this.debug({
        type: 'breadcrumb',
        message: 'client:openChannel:delayed',
        data: {
          connectionState: this.getConnectionState(),
          service: channelRequest.options.service,
          name: channelRequest.options.name,
        },
      });
    }

    const closeChannel = () => {
      if (channelRequest.closeRequested) {
        this.debug({
          type: 'breadcrumb',
          message: 'client:closeChannel:already requested',
          data: {
            channelId: channelRequest.channelId,
            service: channelRequest.options.service,
            name: channelRequest.options.name,
          },
        });

        return;
      }

      channelRequest.closeRequested = true;

      if (!channelRequest.isOpen) {
        this.debug({
          type: 'breadcrumb',
          message: 'client:closeChannel:channel not open',
          data: {
            connectionState: this.getConnectionState(),
            channelId: channelRequest.channelId,
            service: channelRequest.options.service,
            name: channelRequest.options.name,
          },
        });

        // Channel is not open and we're not connected, let's just remove it from our list.
        // If we're connected, it means there's an inflight open request
        // then we'll be sending a close request right after it's done opening
        // so that we can use the channel ID when closing
        if (this.getConnectionState() !== ConnectionState.CONNECTED) {
          this.channelRequests = this.channelRequests.filter((cr) => cr !== channelRequest);
        }

        return;
      }

      this.requestCloseChannel(channelRequest);
    };

    return closeChannel;
  };

  /** @hidden */
  private requestOpenChannel = (channelRequest: ChannelRequest<Ctx>) => {
    const { options, openChannelCb } = channelRequest;

    if (!this.connectOptions) {
      this.onUnrecoverableError(new CrosisError('Expected connectionOptions'));

      return;
    }

    const { skip } = options;
    if (skip && skip(this.connectOptions.context)) {
      this.debug({
        type: 'breadcrumb',
        message: 'requestOpenChannel:explicit skip',
        data: {
          service: options.service,
          name: options.name,
        },
      });

      return;
    }

    let { action } = options;
    if (!action) {
      action =
        options.name == null
          ? api.OpenChannel.Action.CREATE
          : api.OpenChannel.Action.ATTACH_OR_CREATE;
    }

    if (channelRequest.channelId) {
      this.onUnrecoverableError(new CrosisError('Unexpected channelId'));

      return;
    }

    const service =
      typeof options.service === 'string'
        ? options.service
        : options.service(this.connectOptions.context);

    // Random base36 int
    const ref = Number(Math.random().toString().split('.')[1]).toString(36);

    this.debug({
      type: 'breadcrumb',
      message: 'requestOpenChannel',
      data: {
        name: options.name,
        service,
        action,
        ref,
      },
    });

    const chan0 = this.getChannel(0);

    // Not using Channel.request here because we want to
    // resolve the response synchronously. We can receive
    // openChanRes and a command on the requested channel
    // in a single tick, using promises here would causes us to
    // handle the incoming command before openChanRes, leading to errors

    chan0.send({
      ref,
      openChan: {
        name: options.name,
        service,
        action,
      },
    });

    const dispose = chan0.onCommand((cmd: api.Command) => {
      if (ref !== cmd.ref) {
        return;
      }

      dispose();

      if (cmd.openChanRes == null) {
        this.onUnrecoverableError(new CrosisError('Expected openChanRes on command'));

        return;
      }

      const { id, state, error } = cmd.openChanRes;

      this.debug({
        type: 'breadcrumb',
        message: 'requestOpenChannel:openChanRes',
        data: {
          id,
          state,
          error,
          ref,
        },
      });

      if (!this.connectOptions) {
        this.onUnrecoverableError(new CrosisError('Expected connectionOptions'));

        return;
      }

      if (state === api.OpenChannelRes.State.ERROR) {
        this.onUnrecoverableError(
          new CrosisError(`Channel open resulted with an error: ${error || 'with no message'}`),
        );

        return;
      }

      if (typeof id !== 'number' || typeof state !== 'number') {
        this.onUnrecoverableError(new CrosisError('Expected state and channel id'));

        return;
      }

      if (this.channels[id] != null) {
        this.onUnrecoverableError(new CrosisError(`Channel with id ${id} already exists`));

        return;
      }

      const channel = new Channel({
        id,
        name: channelRequest.options.name,
        service,
        onUnrecoverableError: this.onUnrecoverableError,
        send: this.send,
      });
      this.channels[id] = channel;

      // TODO we should stop relying on mutating the same channelRequest
      (channelRequest as ChannelRequest<Ctx>).channelId = id;
      (channelRequest as ChannelRequest<Ctx>).isOpen = true;

      // Make sure to save this value as the user can call closeChannel within openChannelCb
      // we want to avoid making the call to requestCloseChannel twice, once from within
      // openChannelCb and once here.
      const { closeRequested } = channelRequest;

      if (closeRequested) {
        // While we're opening the channel, we got a request to close this channel
        // let's take care of that and request a close. The reason we call it before `openChannelCb`
        // is just to make sure that channel has a status of `closing`
        this.requestCloseChannel(channelRequest);

        // we don't call the open callback here, because it violates the assumption that an opened
        // channel is open (requestCloseChannel sets the channel to closing immediately).

        return;
      }

      (channelRequest as ChannelRequest<Ctx>).cleanupCb = openChannelCb({
        channel,
        context: this.connectOptions.context,
      });
    });
  };

  /** @hidden */
  private requestCloseChannel = async (channelRequest: ChannelRequest<Ctx>) => {
    if (!channelRequest.isOpen) {
      this.onUnrecoverableError(new CrosisError('Tried to request a channel close before opening'));

      return;
    }

    const { channelId } = channelRequest;

    const chan = this.getChannel(channelRequest.channelId);
    chan.status = 'closing';

    const chan0 = this.getChannel(0);

    if (!chan0) {
      this.onUnrecoverableError(
        new CrosisError('Tried to request a channel close but there was no chan0'),
      );

      return;
    }

    this.debug({
      type: 'breadcrumb',
      message: 'requestCloseChannel',
      data: {
        id: channelId,
        name: channelRequest.options.name,
        service: channelRequest.options.service,
      },
    });

    const res = await chan0.request({
      closeChan: {
        action: api.CloseChannel.Action.TRY_CLOSE,
        id: channelRequest.channelId,
      },
    });

    if (res.channelClosed) {
      this.debug({
        type: 'breadcrumb',
        message: 'requestCloseChannel:chan0Closed',
        data: {
          id: channelId,
          name: channelRequest.options.name,
          service: channelRequest.options.service,
        },
      });
    } else {
      if (res.closeChanRes == null) {
        this.onUnrecoverableError(new CrosisError('Expected closeChanRes'));

        return;
      }

      const { id } = res.closeChanRes;

      if (id == null) {
        this.onUnrecoverableError(new CrosisError(`Expected id, got ${id}`));

        return;
      }

      if (id !== channelId) {
        this.onUnrecoverableError(
          new CrosisError(`Expected id from closeChanRes to be ${channelId} got ${id}`),
        );

        return;
      }

      this.debug({
        type: 'breadcrumb',
        message: 'requestCloseChannel:closeChanRes',
        data: {
          id: channelId,
          name: channelRequest.options.name,
          service: channelRequest.options.service,
          closeStatus: res.closeChanRes.status,
        },
      });
    }

    this.channelRequests = this.channelRequests.filter((cr) => cr !== channelRequest);
    delete this.channels[channelId];

    chan.handleClose({ initiator: 'channel', willReconnect: false });
    if (channelRequest.cleanupCb) {
      channelRequest.cleanupCb({ initiator: 'channel', willReconnect: false });
    }

    // Next up: we will check if there are any channels with the same name
    // that are queued up for opening. We have deferred the opening of the channel
    // until after the current open one closes (see `openChannel`) because the
    // protocol doesn't allow opening multiple channels with the same name

    if (!channelRequest.options.name || this.connectionState !== ConnectionState.CONNECTED) {
      return;
    }

    const nextRequest = this.channelRequests.find(
      (cr) => cr.options.name === channelRequest.options.name,
    );

    if (!nextRequest) {
      return;
    }

    this.requestOpenChannel(nextRequest);
  };

  /**
   * Closes the connection.
   * - `open` must have been called before calling this method
   * - If we haven't connected yet, open callback will be called with an error
   * - If there's an open WebSocket connection it will be closed
   * - Any open channels will be closed
   *   - Does not clear openChannel requests
   *   - Otherwise returned cleanup callback is called
   *
   *  - expectReconnect: if true, the client will expects to try to reconnect,
   *  e.g., a temporary network issue with an explicit reconnect handler.
   */
  public close = ({ expectReconnect } = { expectReconnect: false }): void => {
    if (this.destroyed) {
      return;
    }

    this.debug({
      type: 'breadcrumb',
      message: expectReconnect ? 'close:temporary' : 'close:intentional',
    });

    if (!this.chan0Cb || !this.connectOptions) {
      const error = new CrosisError('Must call client.open before closing');
      this.onUnrecoverableError(error);

      // throw to stop the execution of the caller
      throw error;
    }

    // If the close is intentional, let's unset the metadata
    // the client may be re-used to connect to another repl.
    // If it is temporary, the client should reuse the metadata
    // when it reconnects.
    this.connectionMetadata = null;

    this.handleClose(expectReconnect ? ClientCloseReason.Temporary : ClientCloseReason.Intentional);
  };

  /**
   * Destroy closes the connection, so all the rules of `close` apply here.
   * The only difference is that `destroy` renders the client unusable afterwards.
   * It will also cleanup all saved `openChannel` calls freeing the callbacks and
   * avoiding leaks.
   */
  public destroy = (): void => {
    if (this.destroyed) {
      return;
    }

    this.destroyed = true;
    this.debug({ type: 'breadcrumb', message: 'status:destroy' });

    this.handleClose(ClientCloseReason.ErrorOrDestroy);

    this.debug = () => {};
    this.connectionStateChangeFuncs = [];
    this.userUnrecoverableErrorHandler = null;
    this.channelRequests = [];
    this.destroyed = true;
  };

  /**
   * @hidden
   * Gets a channel by Id
   * */
  public getChannel = (id: number): Channel => {
    const chan = this.channels[id];

    // this.debug({
    //   type: 'breadcrumb',
    //   message: 'getChannel',
    //   data: {
    //     id,
    //   },
    // });

    if (!chan) {
      const error = new CrosisError(`No channel with number ${id}`);

      this.onUnrecoverableError(error);

      throw error;
    }

    return chan;
  };

  /**
   * Calls all the registered logging/debugging functions
   *
   * @hidden
   */
  private debug = (log: DebugLog<Ctx>): void => {
    this.debugFuncs.forEach((func) => func(log));
  };

  /**
   * Adds a logging/debugging function. Returns a function that will remove
   * the callback
   */
  public onDebugLog = (debugFunc: (log: DebugLog<Ctx>) => void): (() => void) => {
    this.debugFuncs.push(debugFunc);

    return () => {
      const idx = this.debugFuncs.indexOf(debugFunc);
      if (idx > -1) {
        this.debugFuncs.splice(idx, 1);
      }
    };
  };

  /**
   * Calls all the listeners for connection state updates. All connection state
   * updates should go through this function.
   *
   * @hidden
   */
  private setConnectionState = (connectionState: ConnectionState): void => {
    this.connectionState = connectionState;
    setTimeout(() => {
      // We need to defer these so that the connection state is announced to
      // a listener _after_ the changes for the connection state have been
      // applied. For example, if a user listens for connection state changes
      // and then calls `client.openChannel` in the listener, outstanding
      // channel requests will be processed before the listener is called.

      this.connectionStateChangeFuncs.forEach((f) => f(connectionState));
    }, 0);
  };

  /**
   * Sets a listener for connection state changes.
   *
   * @returns cleanup function that removes the listener
   */
  public onConnectionStateChange = (
    connectionStateChangeFunc: (connectionState: ConnectionState) => void,
  ): (() => void) => {
    this.connectionStateChangeFuncs.push(connectionStateChangeFunc);

    return () => {
      const idx = this.connectionStateChangeFuncs.indexOf(connectionStateChangeFunc);
      if (idx > -1) {
        this.connectionStateChangeFuncs.splice(idx, 1);
      }
    };
  };

  /**
   * Gets the current connection state.
   *
   * The listener functions are only called when the connection state changes.
   * This function can be used to get the current state ahead of setting up a
   * listener.
   *
   * @returns the current ConnectionState
   * */
  public getConnectionState = (): ConnectionState => this.connectionState;

  /**
   * Adds a listener for BootStatus messages coming in from the backend
   * before we acquire and connect to the container.
   */
  public onBootStatus = (bootStatusFunc: (command: api.BootStatus) => void): (() => void) => {
    this.bootStatusFuncs.push(bootStatusFunc);

    return () => {
      const idx = this.bootStatusFuncs.indexOf(bootStatusFunc);
      if (idx > -1) {
        this.bootStatusFuncs.splice(idx, 1);
      }
    };
  };

  /**
   * Adds a listener for the "firewall denied" condition, which occurs when
   * a user from firewalledreplit.com tries to connect to a Repl which has
   * already been started in regular mode.
   *
   * By default, throw an unrecoverable error, but this can be overridden if
   * clients want to do something different here.
   */
  public onFirewallDenied = () => {
    this.onUnrecoverableError(
      new CrosisError("Can't connect to unfirewalled repl from firewall mode"),
    );
  };

  /**
   * Set a function to handle unrecoverable error.
   *
   * Unrecoverable errors are internal errors or invariance errors
   * caused by the user mis-using the client.
   */
  public setUnrecoverableErrorHandler = (onUnrecoverableError: (e: CrosisError) => void): void => {
    this.userUnrecoverableErrorHandler = onUnrecoverableError;
  };

  /**
   * Gets the current connection metadata used by the websocket, or null if the
   * websocket is not present.
   */
  public getConnectionMetadata = (): GovalMetadata | null => this.connectionMetadata;

  /** @hidden */
  private connect = async ({
    tryCount,
    websocketFailureCount,
    connectionId,
    delayMs = 0,
  }: {
    tryCount: number;
    websocketFailureCount: number;
    connectionId: number; // used to disambiguate open calls while async behavior is in flight.
    delayMs?: number;
  }) => {
    this.debug({
      type: 'breadcrumb',
      message: 'status:connecting',
      data: {
        connectionState: this.connectionState,
        connectTries: tryCount,
        websocketFailureCount,
        readyState: this.ws ? this.ws.readyState : undefined,
        chan0CbExists: Boolean(this.chan0Cb),
      },
    });

    if (this.getConnectionState() !== ConnectionState.DISCONNECTED) {
      const error = new CrosisError('Client must be disconnected to connect');
      this.onUnrecoverableError(error);

      throw error;
    }

    if (this.ws) {
      const error = new CrosisError('Unexpected existing websocket instance');
      this.onUnrecoverableError(error);

      throw error;
    }

    if (!this.connectOptions) {
      const error = new CrosisError('Expected connectionOptions');
      this.onUnrecoverableError(error);

      throw error;
    }

    if (!this.chan0Cb) {
      this.onUnrecoverableError(new CrosisError('Expected chan0Cb'));

      return;
    }

    if (this.chan0CleanupCb) {
      this.onUnrecoverableError(
        new CrosisError('Unexpected chan0CleanupCb, are you sure you closed'),
      );

      return;
    }

    if (this.channelRequests.some((cr) => cr.isOpen)) {
      this.onUnrecoverableError(new CrosisError('All channels should be closed when we connect'));

      return;
    }

    if (Object.keys(this.channels).length) {
      this.onUnrecoverableError(new CrosisError('Found an an unexpected existing channels'));

      return;
    }

    if (this.connectTimeoutId) {
      this.onUnrecoverableError(new CrosisError('Unexpected connectTimeoutId'));

      return;
    }

    this.setConnectionState(ConnectionState.CONNECTING);

    const chan0 = new Channel({
      id: 0,
      name: 'chan0',
      service: 'chan0',
      onUnrecoverableError: this.onUnrecoverableError,
      send: this.send,
    });
    this.channels[0] = chan0;

    // We'll emit bootStatus throughout the lifetime of the channel
    // bootStatus messages may come in after container state is ready
    // and so we don't want to dispose this listener until the current
    // connection is completely disposed, which automatically disposes
    // this channel and attached listeners
    chan0.onCommand((cmd) => {
      const bootStatus = cmd.bootStatus;
      if (bootStatus != null) {
        this.bootStatusFuncs.forEach((cb) => cb(bootStatus));
      }
    });

    chan0.onCommand((cmd) => {
      const redirect = cmd.redirect;
      if (redirect != null) {
        return this.handleRedirect(redirect.url);
      }
    });

    if (delayMs > 0) {
      // Wait in the CONNECTING state, like `retryConnect`, so `close` and
      // `destroy` cancel the pending reconnect through `retryTimeoutId`.
      this.retryTimeoutId = setTimeout(() => {
        this.retryTimeoutId = null;
        chan0.handleClose({ initiator: 'client', willReconnect: true });
        delete this.channels[0];
        this.setConnectionState(ConnectionState.DISCONNECTED);
        this.connect({ tryCount, websocketFailureCount, connectionId });
      }, delayMs);

      return;
    }

    if (!this.connectOptions.reuseConnectionMetadata || this.connectionMetadata === null) {
      if (this.fetchTokenAbortControllers.get(connectionId)) {
        this.onUnrecoverableError(new CrosisError('Expected fetchTokenAbortController to be null'));

        return;
      }

      const abortController = new AbortController();
      this.fetchTokenAbortControllers.set(connectionId, abortController);

      let connectionMetadataFetchResult;
      try {
        connectionMetadataFetchResult = await this.connectOptions.fetchConnectionMetadata(
          abortController.signal,
        );
      } catch (e) {
        let err: CrosisError;
        if (e instanceof CrosisError) {
          err = e;
        } else if (e instanceof Error) {
          err = new CrosisError(e.message);
        } else if (
          e &&
          typeof e === 'object' &&
          'message' in e &&
          typeof (e as Record<string, string>).message === 'string'
        ) {
          err = new CrosisError((e as Record<string, string>).message);
        } else if (typeof e === 'string') {
          err = new CrosisError(e);
        } else {
          err = new CrosisError('Unknown error when fetching connection metadata');
        }

        // wrap the error with some context.
        err = new CrosisError(
          err.message,
          { ...err.extras, from: 'fetchConnectionMetadata' },
          err.tags,
        );

        this.onUnrecoverableError(err);

        return;
      }

      this.fetchTokenAbortControllers.delete(connectionId);

      const connectionMetadata = connectionMetadataFetchResult;

      if (abortController.signal.aborted) {
        // Just return. The user called `client.close` leading to a connectionMetadata abort
        // chan0Cb will be called with with an error Channel close, no need to do anything here.

        return;
      }

      if (connectionMetadata.error === FetchConnectionMetadataError.Aborted) {
        // A client cannot unilaterally choose to abort. If the abortController is not aborted
        // the client must either return an error or valid metadata.

        this.onUnrecoverableError(
          new CrosisError(
            'Client received abort from fetchConnectionMetadata, but the request was not aborted.',
          ),
        );

        return;
      }

      if (connectionMetadata.error === FetchConnectionMetadataError.Retriable) {
        this.retryConnect({
          tryCount: tryCount + 1,
          websocketFailureCount,
          chan0,
          error: new CrosisError('Retriable error'),
          connectionId: connectionId,
        });

        return;
      }

      if (this.getConnectionState() !== ConnectionState.CONNECTING) {
        // between the time we started the connect call and now the client changed state.
        // without hitting the abort controller.

        this.onUnrecoverableError(
          new CrosisError(
            'Client entered wrong state during connect(); connected=' +
              (this.getConnectionState() === ConnectionState.CONNECTED ? 'true' : 'false'),
          ),
        );

        return;
      }

      if (connectionMetadata.error) {
        this.onUnrecoverableError(CrosisError.fromError(connectionMetadata.error));

        return;
      }

      this.connectionMetadata = connectionMetadata;
    }

    if (websocketFailureCount === 3 && this.connectOptions.pollingHost) {
      // Report that we fell back to polling
      this.debug({
        type: 'breadcrumb',
        message: 'websocket:polling fallback',
      });
    }

    const isPolling = websocketFailureCount >= 3 && this.connectOptions.pollingHost;
    const WebSocketClass = isPolling
      ? EIOCompat
      : getWebSocketClass(this.connectOptions.WebSocketClass);
    const connStr = getConnectionStr(
      this.connectionMetadata,
      isPolling ? this.connectOptions.pollingHost : undefined,
    );
    const ws = new WebSocketClass(connStr);

    ws.binaryType = 'arraybuffer';
    ws.onmessage = this.onSocketMessage;
    this.ws = ws;

    // We'll use this to determine whether or not we should consider the next
    // failure a websocket failure and fallback to polling. If we were able to
    // pass the handshake phase at some point, then websockets work fine.
    let didWebsocketsWork = false;

    // We'll use this to determine whether or not we should consider the next
    // polling implementation failure to require a fresh metadata. If we were
    // able to receive any messages on channel 0, then the current metadata
    // should still be valid.
    let didReceiveAnyCommand = false;

    /**
     * Failure can happen due to a number of reasons
     * 1- Abrupt socket closure
     * 2- Timed out connection request
     * 3- ContainerState.SLEEP command
     * 4- User calling `close` before we connect
     */
    let onFailed: ((err: CrosisError, retriable?: boolean) => void) | null = null;

    ws.onerror = () => {
      if (!onFailed) {
        this.onUnrecoverableError(new CrosisError('Got websocket error but no `onFailed` cb'));

        return;
      }

      onFailed(new CrosisError('WebSocket errored'));
    };

    /**
     * Abrupt socket closures should report failed
     */
    ws.onclose = (event: CloseEvent | Event) => {
      if (!onFailed) {
        this.onUnrecoverableError(new CrosisError('Got websocket closure but no `onFailed` cb'));

        return;
      }

      let retriable = true;
      let errorMessage = 'WebSocket closed before we got READY';

      if (WebSocketClass === EIOCompat) {
        if (!didReceiveAnyCommand) {
          // The polling implementation doesn't convey the Websocket close
          // event. Let's assume that we need to request a new token.
          this.connectionMetadata = null;
        }
      } else if ('code' in event) {
        const closeEvent = <CloseEvent>event;
        if (closeEvent.code === CloseCode.POLICY_VIOLATION) {
          // This means that the token was rejected. Even though this is a
          // permanent error from the perspective of the infrastructure, most
          // of the time it can be corrected by fetching a new token, since
          // this happens during cluster transfers most of the time (although
          // sometimes it also happens when a particular Repl is taken down).
          // TODO: Make the takedown case return an USER_ERROR to have more
          // clarity about why the Repl couldn't run.
          this.connectionMetadata = null;
        } else if (closeEvent.code === CloseCode.USER_ERROR) {
          errorMessage = 'Repl not allowed to run at this time. Please try again later.';
          retriable = false;
        } else if (closeEvent.code === CloseCode.FIREWALL_DENIED) {
          errorMessage = "Can't connect to unfirewalled repl from firewall mode";
          retriable = false;
        } else if (closeEvent.code === CloseCode.CONCURRENT_REPL_LIMIT) {
          errorMessage =
            'You have reached the concurrent Repl limit. Please shut down other Repls.';
          retriable = false;
        }
      }

      onFailed(new CrosisError(errorMessage), retriable);
    };

    ws.onopen = () => {
      if (WebSocketClass === EIOCompat) {
        return;
      }

      // From this point on, we count this connection as successful.
      didWebsocketsWork = true;
    };

    /**
     * If the container stops responding for `timeout` period, we will throw.
     * The container is expected to regularly send status updates if it is still
     * working and healthy.
     *
     * Every time we get a message we reset the connection timeout this is because
     * it signifies that the connection should eventually work.
     */
    let resetTimeout = () => {};
    let cancelTimeout = () => {};
    const { timeout } = this.connectOptions;
    if (timeout !== null) {
      cancelTimeout = () => {
        this.debug({ type: 'breadcrumb', message: 'timeout:cancel' });

        if (this.connectTimeoutId) {
          clearTimeout(this.connectTimeoutId);
          this.connectTimeoutId = null;
        }
      };

      resetTimeout = () => {
        // TODO: this can and is run asynchronously (on chan0 message receipts)
        // does this mean it could end up interlaced like the metadata fetch?

        this.debug({ type: 'breadcrumb', message: 'timeout:reset' });

        if (this.connectTimeoutId) {
          clearTimeout(this.connectTimeoutId);
        }

        this.connectTimeoutId = setTimeout(() => {
          this.debug({ type: 'breadcrumb', message: 'timeout:hit' });

          if (!onFailed) {
            this.onUnrecoverableError(
              new CrosisError('Connecting timed out but there was no `onFailed` cb'),
            );

            return;
          }

          onFailed(new CrosisError('timeout'));
        }, timeout);
      };

      resetTimeout();
    }

    /**
     * Listen to incoming commands
     * Every time we get a message we reset the connection timeout (if it exists)
     * this is because it signifies that the connection will eventually work.
     *
     * If we ever get a ContainerState READY we can officially
     * say that the connection is successful and we open chan0 and other `chanReq`s
     *
     * If we ever get ContainerState SLEEP it means that something went wrong
     * and connection should be dropped
     */
    const unlistenChan0 = chan0.onCommand((cmd: api.Command) => {
      didReceiveAnyCommand = true;
      // Every time we get a message on channel0
      // we will reset the timeout
      resetTimeout();

      if (cmd.firewallDenied != null) {
        this.onFirewallDenied();

        return;
      }

      if (cmd.containerState == null) {
        return;
      }

      if (cmd.containerState.state == null) {
        this.onUnrecoverableError(new CrosisError('Got containerState but state was not defined'));

        return;
      }

      const { state } = cmd.containerState;

      this.debug({
        type: 'breadcrumb',
        message: 'container:state',
        data: state,
      });

      const StateEnum = api.ContainerState.State;

      switch (state) {
        case StateEnum.READY: {
          // Once we're READY we can stop listening to incoming commands
          unlistenChan0();

          cancelTimeout();

          this.handleConnect(chan0);

          break;
        }
        case StateEnum.SLEEP:
          if (!onFailed) {
            this.onUnrecoverableError(new CrosisError('Got SLEEP but there was no `onFailed` cb'));

            return;
          }

          onFailed(new CrosisError('Got SLEEP as container state'));

          break;

        default:
      }
    });

    const currentChan0 = this.getChannel(0);
    const currentConnectOptions = this.connectOptions;

    onFailed = (error: CrosisError, retriable = true) => {
      // Make sure this function is not called multiple times.
      onFailed = null;

      // Cleanup related to this connection try. If we retry connecting a new `WebSocket` instance
      // will be used in addition to new `cancelTimeout` and `unlistenChan0` functions.
      this.cleanupSocket();
      cancelTimeout();
      unlistenChan0();

      if (this.connectOptions !== currentConnectOptions || this.getChannel(0) !== currentChan0) {
        this.onUnrecoverableError(
          new CrosisError('onFailed got called but client is in a different connecting context'),
        );

        return;
      }

      if (!retriable) {
        this.onUnrecoverableError(error);
        return;
      }

      this.retryConnect({
        tryCount: tryCount + 1,
        websocketFailureCount: didWebsocketsWork ? 0 : websocketFailureCount + 1,
        chan0,
        error,
        connectionId,
      });
    };
  };

  /**
   * Attempt to reconnect after a short delay.
   *
   * @hidden
   */
  private retryConnect = ({
    tryCount,
    websocketFailureCount,
    chan0,
    error,
    connectionId,
  }: {
    tryCount: number;
    websocketFailureCount: number;
    chan0: Channel;
    error: CrosisError;
    connectionId: number; // a retried connection is the same connection ID as the original.
  }) => {
    if (this.retryTimeoutId) {
      this.onUnrecoverableError(new CrosisError('Unexpected existing retryTimeoutId'));

      return;
    }

    if (!this.chan0Cb) {
      this.onUnrecoverableError(new CrosisError('Expected chan0Cb when scheduling a retry'));

      return;
    }

    if (!this.connectOptions) {
      this.onUnrecoverableError(new CrosisError('Expected connectOptions when scheduling a retry'));

      return;
    }

    if (tryCount >= MAX_RETRY_COUNT && this.redirectInitiatorURL) {
      this.debug({
        type: 'breadcrumb',
        message: 'client:redirectInitiatorFallback',
        data: {
          connectionState: this.connectionState,
          connectTries: tryCount,
          websocketFailureCount,
          error,
          wsReadyState: this.ws ? this.ws.readyState : undefined,
        },
      });

      return this.redirectInitiatorFallback();
    }

    this.retryTimeoutId = setTimeout(() => {
      if (!this.chan0Cb) {
        this.onUnrecoverableError(new CrosisError('Scheduled retry is called after we closed?'));

        return;
      }

      this.retryTimeoutId = null;

      this.debug({
        type: 'breadcrumb',
        message: 'status:retrying',
        data: {
          connectionState: this.connectionState,
          connectTries: tryCount,
          websocketFailureCount,
          error,
          wsReadyState: this.ws ? this.ws.readyState : undefined,
        },
      });
      chan0.handleClose({ initiator: 'client', willReconnect: true });
      delete this.channels[0];

      this.setConnectionState(ConnectionState.DISCONNECTED);

      // we refire here with the same connectionId. if we got here, we're retrying
      // the same connection; if we have a new connection, this should have been
      // cleared.
      this.connect({ tryCount, websocketFailureCount, connectionId });
    }, this.connectOptions.getNextRetryDelayMs(tryCount));
  };

  /** @hidden */
  private send = (cmd: api.Command) => {
    const channel = this.getChannel(cmd.channel);
    this.debug({
      type: 'log',
      log: {
        direction: 'out',
        channel: {
          id: cmd.channel,
          name: channel.name,
          service: channel.service,
        },
        cmd,
      },
    });

    const cmdBuf = api.Command.encode(cmd).finish();
    const buffer = cmdBuf.buffer.slice(cmdBuf.byteOffset, cmdBuf.byteOffset + cmdBuf.length);

    if (this.ws == null) {
      this.onUnrecoverableError(new CrosisError('Calling send on a closed client'));

      return;
    }

    this.ws.send(buffer);
  };

  /** @hidden */
  private onSocketMessage = ({ data }: MessageEvent) => {
    const d = new Uint8Array(data);
    const cmd = api.Command.decode(d);
    const channel = this.getChannel(cmd.channel);

    this.debug({
      type: 'log',
      log: {
        direction: 'in',
        channel: {
          id: cmd.channel,
          name: channel.name,
          service: channel.service,
        },
        cmd,
      },
    });

    // Pass it to the right channel
    channel.handleCommand(cmd);
  };

  /**
   * Called when chan0 connects. Opens all other required channels
   *
   * @hidden
   */
  private handleConnect = (chan0: Channel) => {
    if (!this.ws) {
      this.onUnrecoverableError(new CrosisError('Expected Websocket instance'));

      return;
    }

    if (!this.connectOptions) {
      this.onUnrecoverableError(new CrosisError('Expected connectionOptions'));

      return;
    }

    if (!chan0) {
      this.onUnrecoverableError(new CrosisError('Expected chan0 to be truthy'));

      return;
    }

    if (!this.chan0Cb) {
      this.onUnrecoverableError(new CrosisError('Expected chan0Cb to be truthy'));

      return;
    }

    // Update socket closure to do something else
    const onClose = (event: CloseEvent | Event) => {
      if (this.getConnectionState() === ConnectionState.DISCONNECTED) {
        this.onUnrecoverableError(
          new CrosisError('Got a close event on socket but client is in disconnected state'),
        );

        return;
      }

      this.debug({
        type: 'breadcrumb',
        message: 'websocket:close',
        data: {
          event,
        },
      });

      this.handleClose(ClientCloseReason.Disconnected);
    };

    this.ws.onclose = onClose;
    this.ws.onerror = onClose;

    // defer closing until the full connect sequence is complete
    // in case the user decides to call client.close inside a callback.
    const originalClose = this.close;
    this.close = (args) =>
      setTimeout(() => {
        originalClose(args);
      }, 0);

    // connection state possibly has a listener, so it needs the deferred close.
    // note that CONNECTED is set _before_ the chan0Cb to match the
    // pre-10.1 behavior of state being CONNECTED inside the chan0Cb.
    this.connectedAt = Date.now();
    this.setConnectionState(ConnectionState.CONNECTED);
    this.debug({ type: 'breadcrumb', message: 'status:connected' });

    this.channelRequests.forEach((channelRequest) => {
      this.requestOpenChannel(channelRequest);
    });

    this.chan0CleanupCb = this.chan0Cb({
      channel: chan0,
      context: this.connectOptions.context,
    });

    this.close = originalClose;
  };

  /** @hidden */
  private handleClose = (closeReason: ClientCloseReason) => {
    if (closeReason !== ClientCloseReason.ErrorOrDestroy) {
      // If we got here as a result of an error we'll ignore these assertions to avoid
      // infinite recursion in onUnrecoverableError
      if (this.getConnectionState() === ConnectionState.DISCONNECTED) {
        this.onUnrecoverableError(
          new CrosisError('handleClose is called but client already disconnected'),
        );

        return;
      }

      const abortController = this.fetchTokenAbortControllers.get(this.connectionId);
      if (this.ws && abortController) {
        // Fetching connection metadata is required prior to initializing a
        // websocket, we can't have both at the same time as the abort
        // controller is unset after we fetch the connection metadata.
        this.onUnrecoverableError(
          new CrosisError('fetchTokenAbortController and websocket exist simultaneously'),
        );

        return;
      }
    }

    this.debug({
      type: 'breadcrumb',
      message: 'client:handleClose',
      data: {
        closeReason: closeReason,
        connectionState: this.getConnectionState(),
      },
    });

    this.cleanupSocket();

    if (this.retryTimeoutId) {
      // Client was closed while reconnecting
      clearTimeout(this.retryTimeoutId);
      this.retryTimeoutId = null;
    }

    if (this.connectTimeoutId) {
      // Client was closed while waiting for connection
      clearTimeout(this.connectTimeoutId);
      this.connectTimeoutId = null;
    }

    const abortController = this.fetchTokenAbortControllers.get(this.connectionId);
    if (abortController) {
      abortController.abort();
      this.fetchTokenAbortControllers.delete(this.connectionId);
    }

    const willClientReconnect =
      closeReason === ClientCloseReason.Disconnected || closeReason === ClientCloseReason.Temporary;

    const { connectedAt } = this;
    this.connectedAt = null;

    this.channelRequests.forEach((channelRequest) => {
      const willChannelReconnect: boolean = willClientReconnect && !channelRequest.closeRequested;

      this.debug({
        type: 'breadcrumb',
        message: 'client:handleClose:closing channel',
        data: {
          channelId: channelRequest.channelId,
          service: channelRequest.options.service,
          name: channelRequest.options.name,

          closeRequested: channelRequest.closeRequested,
          channelRequestIsOpen: channelRequest.isOpen,
          willChannelReconnect,
          hasWs: Boolean(this.ws),
        },
      });

      if (channelRequest.isOpen) {
        const channel = this.getChannel(channelRequest.channelId);
        channel.handleClose({
          initiator: 'client',
          willReconnect: willChannelReconnect,
        });
        delete this.channels[channelRequest.channelId];
      }

      const { cleanupCb, closeRequested } = channelRequest;

      // Re-set the channel request's state
      // TODO we should stop relying on mutating the same channelRequest
      (channelRequest as ChannelRequest<Ctx>).channelId = null;
      (channelRequest as ChannelRequest<Ctx>).isOpen = false;
      (channelRequest as ChannelRequest<Ctx>).cleanupCb = null;
      (channelRequest as ChannelRequest<Ctx>).closeRequested = false;

      if (cleanupCb) {
        // Call the cleanupCb after we update the values
        // on the channelRequest to make sure any cascading effects
        // have the right values for channelRequest
        cleanupCb({
          initiator: 'client',
          willReconnect: willChannelReconnect,
        });
      }

      if (closeRequested || channelRequest.closeRequested) {
        // Channel closed earlier but we couldn't process the close request
        // or closed during cleanupCb that we just called
        this.channelRequests = this.channelRequests.filter((cr) => cr !== channelRequest);
      }
    });

    if (this.channels[0]) {
      this.channels[0].handleClose({
        initiator: 'client',
        willReconnect: willClientReconnect,
      });
      delete this.channels[0];
    }

    if (Object.keys(this.channels).length !== 0) {
      // this should never happen, because the channelRequests should have
      // triggered cleanup of all this, so dump a bunch of breadcrumbs to
      // help chase down how we got here.
      for (const channel of Object.values(this.channels)) {
        this.debug({
          type: 'breadcrumb',
          message: 'client:handleClose:out of sync',
          data: {
            channelId: channel.id,
            status: channel.status,
            service: channel.service,
            name: channel.name,
          },
        });
      }

      this.channels = {};

      this.onUnrecoverableError(
        new CrosisError('channels out of sync, should have been cleaned up by channelRequests'),
      );

      return;
    }

    if (this.chan0CleanupCb) {
      // Client successfully connected once
      this.chan0CleanupCb({
        initiator: 'client',
        willReconnect: willClientReconnect,
      });
      this.chan0CleanupCb = null;
    } else if (!this.chan0Cb && closeReason !== ClientCloseReason.ErrorOrDestroy) {
      // if we got here as a result of an error we're not gonna call onUnrecoverableError again
      this.onUnrecoverableError(
        new CrosisError(
          '`open` should have been called before `handleClose` (no cleanup or callback function, ' +
            (willClientReconnect ? 'would reconnect' : 'would not reconnect') +
            ')',
          {
            closeReason: closeReason,
            connectionState: this.getConnectionState(),
          },
        ),
      );

      return;
    }

    this.setConnectionState(ConnectionState.DISCONNECTED);

    if (!willClientReconnect) {
      // Client is done being used until the next `open` call.

      this.chan0Cb = null;
      this.connectOptions = null;

      this.debug({
        type: 'breadcrumb',
        message: 'status:closed',
      });

      return;
    }

    let delayMs = 0;
    if (
      closeReason === ClientCloseReason.Disconnected &&
      connectedAt !== null &&
      Date.now() - connectedAt < STABLE_CONNECTION_MS &&
      this.connectOptions
    ) {
      delayMs = this.connectOptions.getNextRetryDelayMs(this.unstableConnectionCount);
      this.unstableConnectionCount++;
    } else {
      this.unstableConnectionCount = 0;
    }

    this.debug({
      type: 'breadcrumb',
      message: 'status:reconnecting',
      data: { delayMs, unstableConnectionCount: this.unstableConnectionCount },
    });

    this.connectionId++;
    this.connect({
      tryCount: 0,
      websocketFailureCount: 0,
      connectionId: this.connectionId,
      delayMs,
    });
  };

  /** @hidden */
  private cleanupSocket = () => {
    const { ws } = this;

    this.debug({
      type: 'breadcrumb',
      message: 'websocket:cleanup',
      data: {
        hasWs: Boolean(ws),
        readyState: ws ? ws.readyState : null,
        connectionState: this.connectionState,
      },
    });

    if (!ws) {
      return;
    }

    this.ws = null;

    ws.onmessage = null;
    ws.onclose = null;
    ws.onopen = null;

    // Replace existing error handler so an error doesn't get thrown.
    // We got here after either `handleClose` so it is safe to ignore
    // any potential remaining errors
    ws.onerror = () => {};

    if (ws.readyState === 0 || ws.readyState === 1) {
      this.debug({
        type: 'breadcrumb',
        message: 'websocket:close',
      });

      ws.close();
    }
  };

  /** @hidden */
  private onUnrecoverableError = (e: CrosisError) => {
    this.debug({
      type: 'breadcrumb',
      message: 'onUnrecoverableError',
      data: {
        message: e.message,
      },
    });

    this.redirectInitiatorURL = null;

    if (this.getConnectionState() !== ConnectionState.DISCONNECTED) {
      try {
        this.handleClose(ClientCloseReason.ErrorOrDestroy);
      } catch (handleCloseErr) {
        // We tried our best to clean up. But we need to keep going and report
        // unrecoverable error regardless of what happens inside handleClose
        // eslint-disable-next-line no-console
        console.error('handleClose errored during unrecoverable error');
        // eslint-disable-next-line no-console
        console.error(handleCloseErr);
      }
    }

    if (this.userUnrecoverableErrorHandler) {
      this.userUnrecoverableErrorHandler(e);

      return;
    }

    // eslint-disable-next-line no-console
    console.error('Please supply your own unrecoverable error handling function');

    throw e;
  };

  private redirectInitiatorFallback = () => {
    if (!this.connectionMetadata) {
      return this.onUnrecoverableError(
        new CrosisError("client's connectionMetadata is null when redirecting to initiator"),
      );
    }
    if (!this.connectOptions) {
      return this.onUnrecoverableError(
        new CrosisError("client's connectOptions is null when redirecting to initiator"),
      );
    }

    if (!this.chan0Cb) {
      return this.onUnrecoverableError(
        new CrosisError("client's chan0Cb is null when redirecting to initiator"),
      );
    }
    const context = this.connectOptions.context;
    const chan0Cb = this.chan0Cb;
    const govalMetadata: GovalMetadata = {
      ...this.connectionMetadata,
    };
    this.redirectInitiatorURL = null;
    const fetchConnectionMetadataResult: FetchConnectionMetadataResult = {
      error: null,
      ...govalMetadata,
    };
    this.close();

    this.open(
      {
        fetchConnectionMetadata: () => Promise.resolve(fetchConnectionMetadataResult),
        WebSocketClass: WebSocket,
        context: context,
      },
      chan0Cb,
    );
  };

  private handleRedirect = (url: string) => {
    this.debug({
      type: 'breadcrumb',
      message: 'client:handleRedirect',
      data: {
        connectionMetadata: this.connectionMetadata,
      },
    });
    if (!this.connectionMetadata) {
      return this.onUnrecoverableError(
        new CrosisError("client's connectionMetadata is null when redirecting"),
      );
    }
    if (!this.connectOptions) {
      return this.onUnrecoverableError(
        new CrosisError("client's connectOptions is null when redirecting"),
      );
    }

    if (!this.chan0Cb) {
      return this.onUnrecoverableError(
        new CrosisError("client's chan0Cb is null when redirecting"),
      );
    }
    const context = this.connectOptions.context;
    const chan0Cb = this.chan0Cb;
    const govalMetadata: GovalMetadata = {
      ...this.connectionMetadata,
      gurl: url,
      wsURL: getRedirectURL(this.connectionMetadata.wsURL, url),
    };
    this.redirectInitiatorURL = this.connectionMetadata.gurl;
    const fetchConnectionMetadataResult: FetchConnectionMetadataResult = {
      error: null,
      ...govalMetadata,
    };
    this.close();

    this.open(
      {
        fetchConnectionMetadata: () => Promise.resolve(fetchConnectionMetadataResult),
        WebSocketClass: WebSocket,
        context: context,
      },
      chan0Cb,
    );
  };
}
