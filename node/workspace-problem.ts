// Render failures at the source boundary without exposing lock contents, owners or OS paths.
export function workspaceProblem(error: unknown): string {
  const e = error as NodeJS.ErrnoException & { detail?: { holder?: unknown; held?: unknown; category?: string } };
  // Newer lock owners already provide a categorized, redacted explanation.
  if (e?.detail?.category) return e.message;
  switch (e?.code) {
    case 'WORKSPACE_LOCK_TIMEOUT':
      return e.detail?.holder
        ? '工作区元数据锁等待超时。请核对原进程是否仍在操作仓库，保留锁，等原操作结束。'
        : '无法核实工作区元数据锁的持有者。请保留现场和锁，核对原进程及目录权限，勿手动解锁。';
    case 'WORKSPACE_BUSY':
      return e.detail?.held
        ? '工作区有还在生效的执行租约。请核对原轮次，等它结束后再试。'
        : '执行租约被占用或无法核实。请保留现场，核对原轮次和进程，勿手动解锁。';
    case 'EPERM': case 'EACCES': return '工作区访问被拒绝。请检查节点服务用户对工作目录的读写和进入权限。';
    case 'EROFS': return '工作区所在卷只读。请核对挂载状态。';
    case 'ENOSPC': return '工作区磁盘空间或文件节点不足。请核对所在卷的可用空间和 inode。';
    case 'EDQUOT': return '工作区文件系统配额用尽。请检查服务用户的磁盘配额。';
    default: return e.message;
  }
}
