import { arg, chat, method, v } from './declare.js';

const session = () => arg('session', v.integer({ min: 1 }));
export default [
  method('rdp.hosts', 'rdp:hosts', {
    params: [chat()],
    doc: { table: 'rdp', returns: 'host list', notes: 'Windows inventory names, addresses, command transports and protection flags for the chat in view.' },
  }),
  method('rdp.connect', 'rdp:connect', {
    params: [chat(), arg('address', v.string({ min: 1, max: 253 })), arg('port', v.integer({ min: 1, max: 65535 }))],
    invalid: 'Invalid remote desktop target.',
    doc: { table: 'rdp', returns: 'void', notes: 'Requests native confirmation before starting the Windows client. Only Windows handles sign-in.' },
  }),
  method('rdp.setBounds', 'rdp:bounds', {
    params: [chat(), session(), arg('bounds', v.bounds(), { shape: ['bounds'] })],
    invalid: 'Invalid remote desktop bounds.',
    doc: { table: 'rdp', returns: 'boolean', notes: 'Positions the native child inside the content area. Null hides it. Stale sessions return false.' },
  }),
  method('rdp.disconnect', 'rdp:disconnect', {
    params: [chat(), session()],
    invalid: 'Invalid remote desktop session.',
    doc: { table: 'rdp', returns: 'void', notes: 'Ends this connection without signing the user out of Windows.' },
  }),
];
