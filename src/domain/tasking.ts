/**
 * ARGUS survey tasking.
 *
 * A task is a request to plan a POLLEN survey. Accepting it creates a draft
 * mission and stops there. Submit, the two-person approval, and launch stay
 * on the mission routes. Nothing in this module arms an aircraft, issues a
 * station command, or describes a weapon.
 */

import { randomUUID } from 'node:crypto';
import { type DB, type Row, all, one, run, now, tx } from '../db.ts';
import { record } from '../ledger.ts';
import { type Principal, actorOf, requireStationScope } from '../auth.ts';
import { notFound } from '../errors.ts';
import { createMission, getMission, type MissionInput } from './missions.ts';
import { postDocument } from '../mapping/publish.ts';

export const TASK_STATUS_SCHEMA = 'infinitum.pollen.survey-task-status.v1';

export interface SurveyTaskInput extends MissionInput {
  source: 'argus';
  externalId: string;
  kind: 'survey';
  note?: string;
}

export interface TaskStatusTarget {
  url?: string;
  token?: string;
}

function taskView(db: DB, row: Row) {
  const mission = getMission(db, row.mission_id);
  return {
    id: row.id as string,
    externalId: row.external_id as string,
    source: 'argus' as const,
    kind: 'survey' as const,
    stationId: row.station_id as string,
    missionId: mission.id,
    missionStatus: mission.status,
    approval: mission.approvedBy ? 'granted' as const : 'required' as const,
    humanApproval: true as const,
    twoPersonRule: true as const,
    autoLaunch: false as const,
    weapons: false as const,
    note: (row.note as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

function taskRow(db: DB, id: string): Row {
  const row = typeof id === 'string' ? one(db, 'SELECT * FROM survey_tasks WHERE id = ?', id) : undefined;
  if (!row) throw notFound('survey task');
  return row;
}

function visible(p: Principal, row: Row) {
  if (p.role === 'station') requireStationScope(p, row.station_id);
}

export function acceptSurveyTask(db: DB, p: Principal, input: SurveyTaskInput) {
  const existing = one(db, 'SELECT * FROM survey_tasks WHERE external_id = ?', input.externalId);
  if (existing) return { task: taskView(db, existing), created: false };

  return tx(db, () => {
    const again = one(db, 'SELECT * FROM survey_tasks WHERE external_id = ?', input.externalId);
    if (again) return { task: taskView(db, again), created: false };
    const mission = createMission(db, p, {
      name: input.name,
      stationId: input.stationId,
      area: input.area,
      noGo: input.noGo,
      minAltM: input.minAltM,
      maxAltM: input.maxAltM,
      maxDurationS: input.maxDurationS,
      cellSizeM: input.cellSizeM,
      requestedAircraft: input.requestedAircraft,
    });
    const id = randomUUID();
    run(db,
      `INSERT INTO survey_tasks (id, external_id, source, kind, mission_id, station_id, note, created_by, created_at)
       VALUES (?,?, 'argus', 'survey', ?,?,?,?,?)`,
      id, input.externalId, mission.id, input.stationId, input.note ?? null, p.id, now());
    record(db, actorOf(p), 'survey_task.accepted', {
      id, externalId: input.externalId, source: 'argus', kind: 'survey', missionId: mission.id, stationId: input.stationId,
    });
    return { task: taskView(db, taskRow(db, id)), created: true };
  });
}

export function listSurveyTasks(db: DB, p: Principal, externalId?: string) {
  const rows = p.role === 'station'
    ? all(db, `SELECT * FROM survey_tasks WHERE station_id = ? AND (?2 IS NULL OR external_id = ?2) ORDER BY created_at DESC`, p.stationId, externalId ?? null)
    : all(db, `SELECT * FROM survey_tasks WHERE (?1 IS NULL OR external_id = ?1) ORDER BY created_at DESC`, externalId ?? null);
  return rows.map((row) => taskView(db, row));
}

export function getSurveyTask(db: DB, p: Principal, id: string) {
  const row = taskRow(db, id);
  visible(p, row);
  return taskView(db, row);
}

export function taskStatusDocument(task: ReturnType<typeof taskView>) {
  return {
    schema: TASK_STATUS_SCHEMA,
    source: 'flower-pollen',
    externalId: task.externalId,
    taskId: task.id,
    missionId: task.missionId,
    missionStatus: task.missionStatus,
    approval: task.approval,
    humanApproval: task.humanApproval,
    autoLaunch: task.autoLaunch,
    weapons: task.weapons,
    kind: task.kind,
  };
}

/** Tell ARGUS the current mission status. The URL comes from process config, never from the request. */
export async function notifySurveyTask(db: DB, p: Principal, id: string, target: TaskStatusTarget) {
  const task = getSurveyTask(db, p, id);
  const payload = taskStatusDocument(task);
  const sent = await postDocument(target.url, target.token, payload);
  const deliveryId = randomUUID();
  tx(db, () => {
    run(db,
      `INSERT INTO external_deliveries (id, channel, ref_id, created_at, payload_json, delivery) VALUES (?,?,?,?,?,?)`,
      deliveryId, 'argus-task', task.id, now(), JSON.stringify(payload), sent.delivery);
    record(db, actorOf(p), 'survey_task.notified', { id: task.id, externalId: task.externalId, delivery: sent.delivery });
  });
  return { task, delivery: sent.delivery, httpStatus: sent.status };
}
