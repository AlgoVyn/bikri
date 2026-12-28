import type { PrinterKv } from '../data/printerConfig.ts';
import { type AgentHealth, agentCompatibleFor } from '../print/agent.ts';

/** A successful agent pairing is kept here until Save so cancelling or reloading cannot orphan it. */
export const AGENT_PENDING_KEY = 'printer_agent_pending';

export type SerialChoice = {
  baudRate: number;
  flowControl: 'none' | 'hardware';
};

/** The baud/flow controls keep their draft even before a port is chosen. */
export function serialChoiceOf(draft: PrinterKv): SerialChoice {
  return {
    baudRate: draft.serial?.baudRate ?? 9600,
    flowControl: draft.serial?.flowControl ?? 'none',
  };
}

/**
 * Applies a baud/flow choice. `draft.serial` is only created by a real
 * `requestPort()` (or a saved printer), so a baud change alone must not make
 * the wizard believe a port is selected.
 */
export function withSerialChoice(
  draft: PrinterKv,
  choice: SerialChoice,
): PrinterKv {
  return draft.serial
    ? { ...draft, serial: { ...draft.serial, ...choice } }
    : draft;
}

/** Whether Next/Save may proceed: the chosen transport has a usable device. */
export function printerConnected(
  draft: PrinterKv,
  health: AgentHealth | null,
  a4 = false,
): boolean {
  switch (draft.transport) {
    case 'system':
      return true;
    case 'usb':
      return Boolean(draft.usb);
    case 'serial':
      return Boolean(draft.serial);
    case 'agent':
      return Boolean(
        health?.paired === true &&
          draft.agent?.token &&
          draft.agent.printerName &&
          (!a4 || draft.agent.mode === 'driver') &&
          agentCompatibleFor(a4 ? 'a4' : 'thermal', health),
      );
    default:
      return false;
  }
}

/** The profile persisted by the wizard, keeping the other mode's saved queue. */
export function savedPrinterProfile(draft: PrinterKv, a4: boolean): PrinterKv {
  if (a4) {
    return {
      ...draft,
      kind: 'a4',
      transport: 'agent',
      agent: draft.agent
        ? { ...draft.agent, mode: 'driver' as const }
        : draft.agent,
      a4_agent: draft.agent
        ? { printerName: draft.agent.printerName, mode: 'driver' as const }
        : undefined,
    };
  }
  return {
    ...draft,
    kind: 'thermal',
    thermal_transport: draft.transport,
    thermal_agent:
      draft.transport === 'agent' && draft.agent
        ? { printerName: draft.agent.printerName, mode: draft.agent.mode }
        : undefined,
  };
}

/** The `kv.printer` patch for switching the active printer kind. */
export function switchedPrinter(
  printer: PrinterKv,
  next: 'thermal' | 'a4',
  health: AgentHealth | null,
): Partial<PrinterKv> {
  const kind = printer.kind === 'a4' ? 'a4' : 'thermal';
  if (next === kind) return {};
  if (next === 'a4') {
    const thermalTransport =
      kind === 'thermal' ? printer.transport : printer.thermal_transport;
    const thermalAgent =
      kind === 'thermal' &&
      printer.transport === 'agent' &&
      printer.agent !== undefined
        ? { printerName: printer.agent.printerName, mode: printer.agent.mode }
        : printer.thermal_agent;
    const a4Agent =
      kind === 'a4' &&
      printer.transport === 'agent' &&
      printer.agent !== undefined
        ? { printerName: printer.agent.printerName, mode: 'driver' as const }
        : printer.a4_agent;
    // Only reuse the A4 queue when the current agent build advertises A4 support;
    // otherwise fall back to the OS dialog and keep the queue saved.
    const useAgent =
      a4Agent !== undefined &&
      health !== null &&
      agentCompatibleFor('a4', health) &&
      printer.agent !== undefined;
    return {
      kind: 'a4',
      transport: useAgent ? 'agent' : 'system',
      ...(thermalTransport ? { thermal_transport: thermalTransport } : {}),
      thermal_agent: thermalAgent,
      ...(a4Agent ? { a4_agent: a4Agent } : {}),
      ...(useAgent && a4Agent && printer.agent
        ? {
            agent: {
              ...printer.agent,
              ...a4Agent,
              mode: 'driver' as const,
            },
          }
        : {}),
    };
  }
  const a4Agent =
    kind === 'a4' &&
    printer.transport === 'agent' &&
    printer.agent !== undefined
      ? { printerName: printer.agent.printerName, mode: 'driver' as const }
      : printer.a4_agent;
  return {
    kind: 'thermal',
    // No saved thermal transport means there was no thermal printer before the A4
    // switch; leave it unset so the shell does not report a ready printer.
    transport: printer.thermal_transport,
    ...(a4Agent ? { a4_agent: a4Agent } : {}),
    ...(printer.thermal_agent && printer.agent
      ? {
          agent: {
            ...printer.agent,
            ...printer.thermal_agent,
          },
        }
      : {}),
  };
}

/** Snapshot/restore the A4 agent queue when the A4 "Print via agent" toggle changes. */
export function a4AgentToggle(
  printer: PrinterKv,
  on: boolean,
): Partial<PrinterKv> {
  if (!on) {
    return {
      transport: 'system',
      ...(printer.transport === 'agent' && printer.agent
        ? {
            a4_agent: {
              printerName: printer.agent.printerName,
              mode: 'driver' as const,
            },
          }
        : {}),
    };
  }
  if (printer.transport === 'agent') return {};
  return {
    transport: 'agent',
    ...(printer.agent
      ? {
          agent: {
            ...printer.agent,
            ...printer.a4_agent,
            mode: 'driver' as const,
          },
        }
      : {}),
  };
}
