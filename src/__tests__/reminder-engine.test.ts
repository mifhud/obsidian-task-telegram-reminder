/**
 * Unit tests for the reminder engine module
 */

import { describe, it, expect } from 'vitest';
import {
  calculateMinutesUntilDue,
  evaluateTask,
  evaluateReminders,
  groupRemindersByType,
  getReminderSummary,
  buildDueDateTime,
  formatMinutesDuration,
  deduplicateRemindersByTaskAndSource,
} from '../reminder-engine.js';
import type { Task, SentLog, Reminder, AppConfig } from '../types.js';

// Helper to create a mock task
const createTask = (overrides: Partial<Task> = {}): Task => ({
  description: 'Test task',
  dueDate: '2026-04-15',
  scheduledDate: null,
  startDate: null,
  createdDate: null,
  endTime: null,
  isDone: false,
  priority: 'none',
  filePath: 'test.md',
  lineNumber: 1,
  rawLine: '- [ ] Test task 📅 2026-04-15',
  recurrence: null,
  ...overrides,
});

// Helper to create empty sent log
const createEmptySentLog = (): SentLog => ({
  reminders: {},
  lastCleanup: new Date().toISOString().split('T')[0],
});

// Default config for tests — reminderMinutes thresholds in minutes
const defaultConfig: Pick<AppConfig, 'reminderMinutes' | 'overdueMinutes' | 'timezone' | 'includeScheduled'> = {
  reminderMinutes: [2880, 1440, 60, 15, 0], // 2d, 1d, 1h, 15m, now
  overdueMinutes: [4320, 1440], // 3d, 1d
  timezone: 'UTC',
  includeScheduled: false,
};

describe('buildDueDateTime', () => {
  it('should default to 23:59 when no endTime', () => {
    const dt = buildDueDateTime('2026-04-15', null);
    expect(dt.getHours()).toBe(23);
    expect(dt.getMinutes()).toBe(59);
  });

  it('should use endTime when provided', () => {
    const dt = buildDueDateTime('2026-04-15', '14:30');
    expect(dt.getHours()).toBe(14);
    expect(dt.getMinutes()).toBe(30);
  });
});

describe('calculateMinutesUntilDue', () => {
  it('should return 0 when exactly at due time for date-only tasks', () => {
    const dueDate = '2026-04-15';
    const today = new Date('2026-04-15T23:59:00Z');

    const minutes = calculateMinutesUntilDue(dueDate, null, today, 'UTC');

    expect(minutes).toBe(0);
  });

  it('should return 2879 for a task due tomorrow at 23:59', () => {
    const dueDate = '2026-04-16';
    const today = new Date('2026-04-15T00:00:00Z');

    const minutes = calculateMinutesUntilDue(dueDate, null, today, 'UTC');

    expect(minutes).toBe(2879);
  });

  it('should return negative minutes for overdue date-only tasks', () => {
    const dueDate = '2026-04-14';
    const today = new Date('2026-04-15T23:59:00Z');

    const minutes = calculateMinutesUntilDue(dueDate, null, today, 'UTC');

    expect(minutes).toBe(-1440);
  });

  it('should use endTime for minute precision', () => {
    const dueDate = '2026-04-15';
    const today = new Date('2026-04-15T13:00:00Z');

    const minutes = calculateMinutesUntilDue(dueDate, '14:00', today, 'UTC');

    expect(minutes).toBe(60);
  });

  it('should return negative when past the endTime', () => {
    const dueDate = '2026-04-15';
    const today = new Date('2026-04-15T15:00:00Z');

    const minutes = calculateMinutesUntilDue(dueDate, '14:00', today, 'UTC');

    expect(minutes).toBe(-60);
  });
});

describe('evaluateTask', () => {
  it('should trigger threshold when minutesUntilDue <= threshold', () => {
    // Date-only task due tomorrow defaults to 23:59, so from 00:00 it's 2879 min away.
    // Thresholds: [2880, 1440, 60, 15, 0] -> only 2880 should fire.
    const task = createTask({ dueDate: '2026-04-16' });
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateTask(task, today, defaultConfig, sentLog);

    expect(reminders.length).toBe(1);
    const thresholds = reminders.map((r) => r.thresholdMinutes).sort((a, b) => a - b);
    expect(thresholds).toEqual([2880]);
  });

  it('should trigger upcoming type for future tasks', () => {
    const task = createTask({ dueDate: '2026-04-16' });
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateTask(task, today, defaultConfig, sentLog);

    expect(reminders.every((r) => r.reminderType === 'upcoming' || r.reminderType === 'due-now')).toBe(true);
  });

  it('should trigger due-now when minutesUntilDue is 0', () => {
    const task = createTask({ dueDate: '2026-04-15' });
    const today = new Date('2026-04-15T23:59:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateTask(task, today, defaultConfig, sentLog);

    const dueNowReminder = reminders.find((r) => r.thresholdMinutes === 0);
    expect(dueNowReminder?.reminderType).toBe('due-now');
  });

  it('should trigger overdue for tasks past due within overdueMinutes', () => {
    // Task was due 1 day ago (1440 min overdue), overdueMinutes=[4320, 1440]
    // Fires for threshold 1440 (1440 >= 1440) but not 4320
    const task = createTask({ dueDate: '2026-04-14' });
    const today = new Date('2026-04-15T23:59:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateTask(task, today, defaultConfig, sentLog);

    const overdueReminders = reminders.filter((r) => r.reminderType === 'overdue');
    expect(overdueReminders.length).toBe(1);
    expect(overdueReminders[0].thresholdMinutes).toBe(-1440);
    expect(overdueReminders[0].minutesUntilDue).toBe(-1440);
  });

  it('should trigger multiple overdue thresholds when sufficiently overdue', () => {
    // Task was due 4 days ago (5760 min overdue), overdueMinutes=[4320, 1440]
    // Fires for both 4320 (5760 >= 4320) and 1440 (5760 >= 1440)
    const task = createTask({ dueDate: '2026-04-11' });
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateTask(task, today, defaultConfig, sentLog);

    const overdueReminders = reminders.filter((r) => r.reminderType === 'overdue');
    expect(overdueReminders.length).toBe(2);
    const thresholds = overdueReminders.map((r) => r.thresholdMinutes).sort((a, b) => a - b);
    expect(thresholds).toEqual([-4320, -1440]);
  });

  it('should not trigger overdue if below minimum overdueMinutes threshold', () => {
    // Task is 15 min overdue, minimum threshold is 1440 — no overdue reminders
    const task = createTask({ dueDate: '2026-04-15', endTime: '23:30' });
    const today = new Date('2026-04-15T23:45:00Z'); // 15 min overdue
    const sentLog = createEmptySentLog();

    const reminders = evaluateTask(task, today, defaultConfig, sentLog);

    expect(reminders.filter((r) => r.reminderType === 'overdue').length).toBe(0);
  });

  it('should not create reminder if already sent', () => {
    const task = createTask({ dueDate: '2026-04-15' });
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    // First evaluation creates reminders
    const firstReminders = evaluateTask(task, today, defaultConfig, sentLog);
    expect(firstReminders.length).toBeGreaterThan(0);

    // Add all keys to sent log
    for (const r of firstReminders) {
      sentLog.reminders[r.key] = {
        sentAt: new Date().toISOString(),
        task: task.description,
        dueDate: task.dueDate!,
        reminderType: r.reminderType,
        filePath: task.filePath,
      };
    }

    // Second evaluation should produce no reminders
    const secondReminders = evaluateTask(task, today, defaultConfig, sentLog);
    expect(secondReminders.length).toBe(0);
  });

  it('should use endTime for minute-level precision', () => {
    // Task due today at 14:00, current time is 13:00 → 60 min away
    // Thresholds: [2880, 1440, 60, 0]; fires for thresholds >= 60: 2880, 1440, 60
    const task = createTask({ dueDate: '2026-04-15', endTime: '14:00' });
    const today = new Date('2026-04-15T13:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateTask(task, today, defaultConfig, sentLog);

    const thresholds = reminders.map((r) => r.thresholdMinutes).sort((a, b) => a - b);
    expect(thresholds).toEqual([60, 1440, 2880]);
    expect(reminders.every((r) => r.minutesUntilDue === 60)).toBe(true);
  });

  it('should handle scheduled dates when enabled', () => {
    const task = createTask({
      dueDate: null,
      scheduledDate: '2026-04-15',
    });
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const configWithScheduled = { ...defaultConfig, includeScheduled: true };
    const reminders = evaluateTask(task, today, configWithScheduled, sentLog);

    expect(reminders.length).toBeGreaterThan(0);
  });

  it('should not remind for scheduled dates when disabled', () => {
    const task = createTask({
      dueDate: null,
      scheduledDate: '2026-04-15',
    });
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateTask(task, today, defaultConfig, sentLog);

    expect(reminders.length).toBe(0);
  });
});

describe('evaluateReminders', () => {
  it('should skip done tasks', () => {
    const tasks = [
      createTask({ isDone: true, dueDate: '2026-04-15' }),
      createTask({ isDone: false, dueDate: '2026-04-15' }),
    ];
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateReminders(tasks, today, defaultConfig, sentLog);

    // All reminders should be from the non-done task
    expect(reminders.every((r) => !r.task.isDone)).toBe(true);
  });

  it('should sort reminders by urgency (most urgent first)', () => {
    const tasks = [
      createTask({ description: 'Far', dueDate: '2026-04-17' }),
      createTask({ description: 'Near', dueDate: '2026-04-15' }),
    ];
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateReminders(tasks, today, defaultConfig, sentLog);

    // Most urgent (smallest minutesUntilDue) should be first
    expect(reminders[0].minutesUntilDue).toBeLessThanOrEqual(reminders[reminders.length - 1].minutesUntilDue);
  });
});

describe('groupRemindersByType', () => {
  it('should group reminders by type', () => {
    const tasks = [
      createTask({ description: 'Task 1', dueDate: '2026-04-15' }),
      createTask({ description: 'Task 2', dueDate: '2026-04-15' }),
      createTask({ description: 'Task 3', dueDate: '2026-04-17' }),
    ];
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateReminders(tasks, today, defaultConfig, sentLog);
    const grouped = groupRemindersByType(reminders);

    // Date-only tasks due today are upcoming at 00:00 and become due-now at 23:59.
    expect(grouped.get('upcoming')?.length).toBeGreaterThan(0);
    // Upcoming reminders for tasks due later
    expect(grouped.get('upcoming')?.length).toBeGreaterThan(0);
  });
});

describe('getReminderSummary', () => {
  it('should calculate summary correctly', () => {
    const tasks = [
      createTask({ description: 'Overdue', dueDate: '2026-04-13' }),
      createTask({ description: 'Today', dueDate: '2026-04-15' }),
      createTask({ description: 'Upcoming', dueDate: '2026-04-17' }),
    ];
    const today = new Date('2026-04-15T00:00:00Z');
    const sentLog = createEmptySentLog();

    const reminders = evaluateReminders(tasks, today, defaultConfig, sentLog);
    const summary = getReminderSummary(reminders);

    expect(summary.total).toBeGreaterThan(0);
    expect(summary.overdue).toBeGreaterThan(0);
    expect(summary.upcoming).toBeGreaterThan(0);
  });
});

describe('formatMinutesDuration', () => {
  it('should format minutes correctly', () => {
    expect(formatMinutesDuration(0)).toBe('0 minutes');
    expect(formatMinutesDuration(1)).toBe('1 minute');
    expect(formatMinutesDuration(30)).toBe('30 minutes');
    expect(formatMinutesDuration(60)).toBe('1 hour');
    expect(formatMinutesDuration(120)).toBe('2 hours');
    expect(formatMinutesDuration(1440)).toBe('1 day');
    expect(formatMinutesDuration(2880)).toBe('2 days');
  });

  it('should handle negative values (overdue)', () => {
    expect(formatMinutesDuration(-60)).toBe('1 hour');
    expect(formatMinutesDuration(-1440)).toBe('1 day');
  });
});

const createReminder = (overrides: Partial<Reminder> = {}): Reminder => ({
  task: createTask(),
  reminderType: 'upcoming',
  reminderSource: 'due',
  minutesUntilDue: 1440,
  thresholdMinutes: 1440,
  key: 'test-key',
  ...overrides,
});

describe('deduplicateRemindersByTaskAndSource', () => {
  it('should keep only one reminder per task+source+date, preferring smallest threshold', () => {
    const reminders = [
      createReminder({ thresholdMinutes: 1440, minutesUntilDue: 60, key: 'k1' }),
      createReminder({ thresholdMinutes: 60, minutesUntilDue: 60, key: 'k2' }),
    ];

    const result = deduplicateRemindersByTaskAndSource(reminders);

    expect(result.length).toBe(1);
    expect(result[0].thresholdMinutes).toBe(60);
  });

  it('should keep separate reminders for different sources', () => {
    const reminders = [
      createReminder({ reminderSource: 'due', thresholdMinutes: 1440, key: 'k1' }),
      createReminder({ reminderSource: 'scheduled', thresholdMinutes: 60, key: 'k2' }),
    ];

    const result = deduplicateRemindersByTaskAndSource(reminders);

    expect(result.length).toBe(2);
  });

  it('should keep separate reminders for different tasks', () => {
    const reminders = [
      createReminder({ thresholdMinutes: 1440, key: 'k1', task: createTask({ filePath: 'a.md', lineNumber: 1 }) }),
      createReminder({ thresholdMinutes: 60, key: 'k2', task: createTask({ filePath: 'b.md', lineNumber: 1 }) }),
    ];

    const result = deduplicateRemindersByTaskAndSource(reminders);

    expect(result.length).toBe(2);
  });

  it('should keep separate reminders for different reminderTypes', () => {
    const reminders = [
      createReminder({ reminderType: 'upcoming', thresholdMinutes: 1440, minutesUntilDue: 1500, key: 'k1' }),
      createReminder({ reminderType: 'due-now', thresholdMinutes: 0, minutesUntilDue: 0, key: 'k2' }),
    ];

    const result = deduplicateRemindersByTaskAndSource(reminders);

    expect(result.length).toBe(2);
  });

  it('should handle mixed due and scheduled reminders for same task', () => {
    const taskBoth = createTask({
      dueDate: '2026-03-31',
      scheduledDate: '2026-03-31',
      filePath: 'test.md',
      lineNumber: 5,
    });

    const reminders = [
      createReminder({
        task: taskBoth,
        reminderSource: 'due',
        reminderType: 'upcoming',
        thresholdMinutes: 1440,
        minutesUntilDue: 1500,
        key: 'k1',
      }),
      createReminder({
        task: taskBoth,
        reminderSource: 'due',
        reminderType: 'upcoming',
        thresholdMinutes: 60,
        minutesUntilDue: 1500,
        key: 'k2',
      }),
      createReminder({
        task: taskBoth,
        reminderSource: 'scheduled',
        reminderType: 'upcoming',
        thresholdMinutes: 1440,
        minutesUntilDue: 1500,
        key: 'k3',
      }),
      createReminder({
        task: taskBoth,
        reminderSource: 'scheduled',
        reminderType: 'upcoming',
        thresholdMinutes: 60,
        minutesUntilDue: 1500,
        key: 'k4',
      }),
    ];

    const result = deduplicateRemindersByTaskAndSource(reminders);

    expect(result.length).toBe(2);
    const dueReminders = result.filter((r) => r.reminderSource === 'due');
    const scheduledReminders = result.filter((r) => r.reminderSource === 'scheduled');
    expect(dueReminders).toHaveLength(1);
    expect(dueReminders[0].thresholdMinutes).toBe(60);
    expect(scheduledReminders).toHaveLength(1);
    expect(scheduledReminders[0].thresholdMinutes).toBe(60);
  });

  it('should return empty array for empty input', () => {
    expect(deduplicateRemindersByTaskAndSource([])).toEqual([]);
  });
});
