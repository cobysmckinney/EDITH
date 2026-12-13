// window.wingman.connections: Settings, Connections, the Microsoft 365
// sign-in. signIn starts it and resolves at once; poll status() while its
// phase is 'signing-in'. Every method resolves the same view. Main
// re-validates the options.
import { arg, method, v } from './declare.js';

export default [
  method('connections.status', 'connections', {
    doc: {
      table: 'connections',
      returns: '`{ microsoft }`',
      notes: 'See the view below. Poll it (the page uses 700 ms) while `phase` is not `idle`.',
    },
  }),
  method('connections.signIn', 'connection-sign-in', {
    params: [arg('options', v.signIn(), { default: {} })],
    invalid: 'Invalid sign-in request.',
    doc: {
      table: 'connections',
      returns: '`status()` result',
      notes: '`{ cloud: \'Global\'\\|\'USGov\'\\|\'USGovDoD\', tenant?, method?: \'browser\'\\|\'device_code\', grantedOnly? }`; anything else is refused by the preload and again in main. Starts the sign-in and resolves at once with `phase: \'signing-in\'`. The client id and permissions are never taken from the renderer.',
      signature: 'signIn(options)',
    },
  }),
  method('connections.cancelSignIn', 'connection-cancel', {
    doc: {
      table: 'connections',
      returns: '`status()` result',
      notes: 'Ends a sign-in started here. One started by `graph_sign_in` in a chat belongs to that chat.',
    },
  }),
  method('connections.signOut', 'connection-sign-out', {
    doc: {
      table: 'connections',
      returns: '`status()` result',
      notes: 'Removes the sign-in from this computer.',
    },
  }),
  method('connections.refresh', 'connection-refresh', {
    doc: {
      table: 'connections',
      returns: '`status()` result',
      notes: '"Check now": renews the sign-in at once.',
    },
  }),
];
