import type { TaskStatus } from '../../libs/saved-pages/model';

export function shouldKeepEmptyActiveSession(
  taskStatus: TaskStatus | null,
  archiveView: 'current' | 'archived',
  taskFilter: 'all' | TaskStatus,
  sessionMatchesSearch: boolean,
): boolean {
  return (
    archiveView === 'current' &&
    sessionMatchesSearch &&
    (taskStatus === 'todo' || taskStatus === 'doing') &&
    (taskFilter === 'all' || taskFilter === taskStatus)
  );
}

export function isPendingTabTaskFocusReady(
  currentStatus: TaskStatus | null | undefined,
  expectedStatus: TaskStatus | null,
): boolean {
  return currentStatus === undefined || currentStatus === expectedStatus;
}
