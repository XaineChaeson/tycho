import type { NodeCommand } from '../shared/node-protocol.ts';

export class NodeAway extends Error {
  override name = 'NodeAway';
  readonly phase: CommandDeliveryPhase;

  constructor(message: string, phase: CommandDeliveryPhase = 'queued') {
    super(message);
    this.phase = phase;
  }
}

// The machine took the command and answered that it could not do it. Told apart from
// NodeAway because the two are different facts about the machine: one was here and failed,
// the other never said anything (runner/host.ts's ListingFailed).
export class NodeRefused extends Error {
  override name = 'NodeRefused';
}

type CommandDeliveryPhase = 'queued' | 'handed_out' | 'received';

export class NodeCommandTimeout extends Error {
  override name = 'NodeCommandTimeout';
  readonly phase: CommandDeliveryPhase;

  constructor(message: string, phase: CommandDeliveryPhase) {
    super(message);
    this.phase = phase;
  }
}

export function commandDeliveryPhase(delivery: Delivery): CommandDeliveryPhase {
  return delivery.received ? 'received' : delivery.everHandedOut ? 'handed_out' : 'queued';
}

export function commandTrace(command: NodeCommand): string {
  return `command_id=${command.id} kind=${command.kind}${'turn_id' in command ? ` turn_id=${command.turn_id}` : ''}`;
}

export interface Delivery {
  canDeliver?: () => boolean;
  // Which machine was given the command: an answer is only that machine's to give (§8.2).
  machineId: string;
  // What was handed over, kept whole for the one command that may not be handed over twice.
  command: NodeCommand;
  // Written into a connection. Not delivered yet: only the machine's own next poll says it
  // took it, and one it does not name is one it never saw (shared/node-protocol.ts).
  handedOut: boolean;
  everHandedOut: boolean;
  // The machine has named it, or answered it: from here on it is in flight, and the answer
  // to a command that never comes back is a state question, never a second send.
  received: boolean;
  bypasses: number;
  waiters: Set<CommandWaiter>;
}

export interface CommandWaiter {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}
