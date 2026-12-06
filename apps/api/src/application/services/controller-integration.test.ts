import { describe, expect, it } from "vitest";
import { openDatabase } from "../../infrastructure/database/sqlite.js";
import { AuditLogRepository } from "../../infrastructure/repositories/audit-log.repository.js";
import { JunctionRepository } from "../../infrastructure/repositories/junction.repository.js";
import { SchedulerRepository } from "../../infrastructure/repositories/scheduler.repository.js";
import { TelemetryRepository } from "../../infrastructure/repositories/telemetry.repository.js";
import { ControllerCommandRepository } from "../../infrastructure/repositories/controller-command.repository.js";
import { JunctionLock } from "./junction-lock.js";
import { JunctionSchedulerService } from "./junction-scheduler.service.js";
import { TelemetryService } from "./telemetry.service.js";
import { ControllerService, type Timer } from "./controller.service.js";
import { SimulatedControllerAdapter } from "../../infrastructure/controller/controller-adapter.js";

class FakeTimer implements Timer { scheduled: Array<{fn:()=>void|Promise<void>;delayMs:number}> = []; schedule(fn:()=>void|Promise<void>, delayMs:number){ this.scheduled.push({fn,delayMs}); return 0; } }

function setup() {
  const db = openDatabase({ filename: ":memory:" });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const telemetryRepo = new TelemetryRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  const cmdRepo = new ControllerCommandRepository(db);
  const lock = new JunctionLock();
  const adapter = new SimulatedControllerAdapter();
  const timer = new FakeTimer();
  const scheduler = new JunctionSchedulerService(junctionRepo, schedulerRepo, auditRepo, lock);
  const controller = new ControllerService(junctionRepo, cmdRepo, auditRepo, adapter, lock, timer, { onAckConfirmed: async ({ junctionId, phase, direction, at }) => { await scheduler.onControllerPhaseConfirmed(junctionId, phase, direction, at); } });
  scheduler.setControllerService(controller);
  const telemetry = new TelemetryService(telemetryRepo, junctionRepo, auditRepo);
  junctionRepo.create({ id: "j-1", name: "J1", mode: "AUTO", desiredState: "GREEN", actualState: "GREEN", controllerStatus: "ONLINE" }, new Date("2026-01-01T00:00:00.000Z"));
  schedulerRepo.saveState({ junctionId: "j-1", activeDirection: "NORTH", requestedDirection: "NORTH", emergencyMode: false, emergencyDirection: null, lastDecisionAt: null, lastDecisionReason: null, updatedAt: "2026-01-01T00:00:00.000Z" });
  return { db, junctionRepo, scheduler, telemetry, controller, cmdRepo, adapter, schedulerRepo };
}

describe("Controller command integration (scheduler)", () => {
  it("normal scheduling dispatches controller command and does not mutate actual until ACK", async () => {
    const { junctionRepo, scheduler, telemetry, cmdRepo } = setup();
    telemetry.processEvent({ event_id:"e1", junction_id:"j-1", vehicle_id:"v1", vehicle_type:"TRUCK", direction:"SOUTH", sequence_no:1, event_type:"VEHICLE_ARRIVED", timestamp:"2026-01-01T00:00:01.000Z" });
    await scheduler.handleTelemetryAccepted({ junctionId:"j-1", reason:"VEHICLE_ARRIVED", eventId:"e1", vehicleId:"v1", direction:"SOUTH", vehicleType:"TRUCK" }, new Date("2026-01-01T00:00:01.000Z"));
    const j = junctionRepo.findById("j-1")!;
    expect(j.actualState).toBe("GREEN"); // unchanged until ACK
    expect(j.desiredState).toBe("YELLOW");
    const pending = cmdRepo.listPendingByJunction("j-1");
    expect(pending.length).toBe(1);
    expect(pending[0].requestedPhase).toBe("YELLOW");
  });

  it("ACK confirms YELLOW and transition worker/advance issues ALL_RED command after deadline", async () => {
    const { junctionRepo, scheduler, telemetry, controller, cmdRepo } = setup();
    telemetry.processEvent({ event_id:"e1", junction_id:"j-1", vehicle_id:"v1", vehicle_type:"TRUCK", direction:"SOUTH", sequence_no:1, event_type:"VEHICLE_ARRIVED", timestamp:"2026-01-01T00:00:01.000Z" });
    await scheduler.handleTelemetryAccepted({ junctionId:"j-1", reason:"VEHICLE_ARRIVED", eventId:"e1", vehicleId:"v1", direction:"SOUTH", vehicleType:"TRUCK" }, new Date("2026-01-01T00:00:01.000Z"));
    const pending = cmdRepo.listPendingByJunction("j-1")[0];
    await controller.processAcknowledgement({ junctionId:"j-1", commandId: pending.id, outcome:"ACK", reportedPhase:"YELLOW" }, new Date("2026-01-01T00:00:02.000Z"));
    const afterAck = junctionRepo.findById("j-1")!;
    expect(afterAck.actualState).toBe("YELLOW");
    expect(afterAck.desiredState).toBe("YELLOW");
    expect(afterAck.transitionDeadlineAt).toBe("2026-01-01T00:00:07.000Z");

    // before deadline
    await scheduler.advanceAndReschedule("j-1", new Date("2026-01-01T00:00:06.999Z"));
    expect(cmdRepo.listPendingByJunction("j-1").length).toBe(0);

    // at deadline issues ALL_RED command
    await scheduler.advanceAndReschedule("j-1", new Date("2026-01-01T00:00:07.000Z"));
    const j = junctionRepo.findById("j-1")!;
    expect(j.actualState).toBe("YELLOW");
    expect(j.desiredState).toBe("ALL_RED");
    const pending2 = cmdRepo.listPendingByJunction("j-1");
    expect(pending2.length).toBe(1);
    expect(pending2[0].requestedPhase).toBe("ALL_RED");
  });

  it("emergency preemption dispatches YELLOW command and completes safely through ACKs", async () => {
    const { junctionRepo, scheduler, telemetry, controller, cmdRepo, schedulerRepo } = setup();
    telemetry.processEvent({ event_id:"em1", junction_id:"j-1", vehicle_id:"amb1", vehicle_type:"EMERGENCY", direction:"SOUTH", sequence_no:1, event_type:"VEHICLE_ARRIVED", timestamp:"2026-01-01T00:00:10.000Z" });
    await scheduler.handleTelemetryAccepted({ junctionId:"j-1", reason:"EMERGENCY_ARRIVED", eventId:"em1", vehicleId:"amb1", direction:"SOUTH", vehicleType:"EMERGENCY" }, new Date("2026-01-01T00:00:10.000Z"));
    expect(junctionRepo.findById("j-1")!.actualState).toBe("GREEN");
    expect(cmdRepo.listPendingByJunction("j-1")[0].requestedPhase).toBe("YELLOW");

    // ACK YELLOW
    const y = cmdRepo.listPendingByJunction("j-1")[0];
    await controller.processAcknowledgement({ junctionId:"j-1", commandId:y.id, outcome:"ACK", reportedPhase:"YELLOW" }, new Date("2026-01-01T00:00:11.000Z"));
    // advance to ALL_RED
    await scheduler.advanceAndReschedule("j-1", new Date("2026-01-01T00:00:16.000Z"));
    const ar = cmdRepo.listPendingByJunction("j-1")[0];
    expect(ar.requestedPhase).toBe("ALL_RED");
    await controller.processAcknowledgement({ junctionId:"j-1", commandId:ar.id, outcome:"ACK", reportedPhase:"ALL_RED" }, new Date("2026-01-01T00:00:16.100Z"));
    // advance to GREEN
    await scheduler.advanceAndReschedule("j-1", new Date("2026-01-01T00:00:18.100Z"));
    const g = cmdRepo.listPendingByJunction("j-1")[0];
    expect(g.requestedPhase).toBe("GREEN");
    expect(g.requestedDirection).toBe("SOUTH");
    await controller.processAcknowledgement({ junctionId:"j-1", commandId:g.id, outcome:"ACK", reportedPhase:"GREEN", reportedDirection:"SOUTH" }, new Date("2026-01-01T00:00:18.200Z"));

    const j = junctionRepo.findById("j-1")!;
    expect(j.actualState).toBe("GREEN");
    expect(j.desiredState).toBe("GREEN");
    expect(schedulerRepo.getState("j-1")!.activeDirection).toBe("SOUTH");
  });

  it("NACK/timeout does not mutate actual state to success", async () => {
    const { junctionRepo, scheduler, telemetry, controller, cmdRepo } = setup();
    telemetry.processEvent({ event_id:"e1", junction_id:"j-1", vehicle_id:"v1", vehicle_type:"TRUCK", direction:"SOUTH", sequence_no:1, event_type:"VEHICLE_ARRIVED", timestamp:"2026-01-01T00:00:01.000Z" });
    await scheduler.handleTelemetryAccepted({ junctionId:"j-1", reason:"VEHICLE_ARRIVED", eventId:"e1", vehicleId:"v1", direction:"SOUTH", vehicleType:"TRUCK" }, new Date("2026-01-01T00:00:01.000Z"));
    const pending = cmdRepo.listPendingByJunction("j-1")[0];
    await controller.processAcknowledgement({ junctionId:"j-1", commandId: pending.id, outcome:"NACK", reason:"fail" }, new Date("2026-01-01T00:00:02.000Z"));
    const j = junctionRepo.findById("j-1")!;
    expect(j.actualState).toBe("GREEN");
    expect(j.controllerStatus).toBe("DEGRADED");
  });
});
