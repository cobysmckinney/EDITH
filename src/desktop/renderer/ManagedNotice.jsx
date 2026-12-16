import React from 'react';

export function ManagedNotice({ policy }) {
  if (!policy?.managed) return null;
  if (policy.invalid) return <div className="managed-notice" role="alert">
    Wingman couldn’t read the administrator policy. Tools, scheduled runs and Remote Desktop are paused. Contact your administrator.
  </div>;
  const off = [
    policy.disableRemoteDesktop && 'Remote Desktop',
    policy.disableScheduledRuns && 'Scheduled tasks and bot runs',
    policy.disableCustomTools && 'Custom JavaScript tools',
    ...policy.disabledTools,
  ].filter(Boolean);
  const ask = policy.requireApproval.filter(name => !policy.disabledTools.includes(name)
    && !(policy.disableRemoteDesktop && name === 'open_remote_desktop'));
  if (!off.length && !ask.length) return null;
  return <aside className="managed-notice" aria-label="Organization policy"><details>
    <summary>Managed by your organization</summary>
    {off.length > 0 && <p><strong>Disabled</strong> · {off.join(', ')}</p>}
    {ask.length > 0 && <p><strong>Approval required every time</strong> · {ask.join(', ')}</p>}
    <p>Your approval rules can add restrictions. Only your administrator can change these settings.</p>
  </details></aside>;
}
