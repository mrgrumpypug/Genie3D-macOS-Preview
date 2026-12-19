import React from 'react';
import { useProjectStore } from '../../../store/useProjectStore';

interface ExportProgressPaneProps {
  format: string;
  onCancel: () => void;
}

export const ExportProgressPane: React.FC<ExportProgressPaneProps> = ({ format, onCancel }) => {
  const {
    exportProgress,
    exportStatusLabel,
    exportStepIndex,
    stepTimes,
    exportFilename,
    exportLocation,
  } = useProjectStore();

  const steps = [
    {
      id: 1,
      title: 'Prepare geometry',
      desc: 'Reading the current mesh',
      time: stepTimes.prep,
    },
    {
      id: 2,
      title: 'Convert and write',
      desc: 'Applying export options and saving the mesh',
      time: stepTimes.repair,
    },
    {
      id: 3,
      title: 'Verify export',
      desc: exportStepIndex === 3 ? exportStatusLabel : 'Confirming the saved file exists',
      time: stepTimes.write,
    },
    {
      id: 4,
      title: 'Ready to use',
      desc: 'Finalizing export',
      time: stepTimes.ready,
    },
  ];

  return (
    <div className="save-export-form">
      <header>
        <h2>Exporting {format.toUpperCase()}...</h2>
        <p>Preparing your model for 3D printing. This may take a moment depending on the size and complexity of your mesh.</p>
      </header>

      {/* Progress Bar & Percentage */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 13, color: '#CBD5E1', fontWeight: 500 }}>{exportStatusLabel}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              style={{
                width: 14,
                height: 14,
                borderRadius: '50%',
                border: '2px solid rgba(59, 130, 246, 0.3)',
                borderTopColor: '#3B82F6',
                animation: 'spin 1s linear infinite',
              }}
            />
            <span style={{ fontSize: 12, color: '#94A3B8' }}>Working...</span>
            <span style={{ fontSize: 18, fontWeight: 700, color: '#F8FAFC', minWidth: 44, textAlign: 'right' }}>
              {exportProgress}%
            </span>
          </div>
        </div>

        {/* Bar */}
        <div
          style={{
            width: '100%',
            height: 8,
            borderRadius: 6,
            background: 'rgba(30, 41, 59, 0.6)',
            overflow: 'hidden',
            position: 'relative',
          }}
        >
          <div
            style={{
              height: '100%',
              width: `${exportProgress}%`,
              background: 'linear-gradient(90deg, #3B82F6 0%, #8B5CF6 100%)',
              borderRadius: 6,
              transition: 'width 0.35s ease-out',
              boxShadow: '0 0 14px rgba(59, 130, 246, 0.65)',
            }}
          />
        </div>
      </div>

      {/* Stepper with checkmarks and times */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {steps.map((step) => {
          const isDone = exportStepIndex > step.id;
          const isActive = exportStepIndex === step.id;

          return (
            <div key={step.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                {/* Step indicator circle */}
                <div
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: '50%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: isDone
                      ? '#2563EB'
                      : isActive
                      ? 'rgba(37, 99, 235, 0.18)'
                      : 'transparent',
                    border: isDone
                      ? 'none'
                      : isActive
                      ? '2px solid #3B82F6'
                      : '2px dashed rgba(71, 85, 105, 0.6)',
                    boxShadow: isActive ? '0 0 10px rgba(59, 130, 246, 0.5)' : 'none',
                  }}
                >
                  {isDone ? (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  ) : isActive ? (
                    <div style={{ width: 8, height: 8, borderRadius: '50%', background: '#3B82F6' }} />
                  ) : null}
                </div>

                {/* Step details */}
                <div>
                  <div
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: isDone ? '#F1F5F9' : isActive ? '#60A5FA' : '#64748B',
                    }}
                  >
                    {step.title}
                  </div>
                  <div style={{ fontSize: 12, color: '#64748B', marginTop: 1 }}>{step.desc}</div>
                </div>
              </div>

              {/* Time */}
              <div
                style={{
                  fontSize: 12,
                  fontFamily: 'monospace',
                  color: isDone ? '#94A3B8' : isActive ? '#60A5FA' : '#475569',
                }}
              >
                {step.time}
              </div>
            </div>
          );
        })}
      </div>

      {/* Destination row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '12px 16px',
          background: 'rgba(15, 23, 42, 0.5)',
          borderRadius: 10,
          border: '1px solid rgba(51, 65, 85, 0.4)',
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#60A5FA" strokeWidth="2">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
        <div style={{ flex: 1, fontSize: 12, color: '#CBD5E1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <span style={{ color: '#94A3B8', marginRight: 6 }}>Destination</span>
          <span>{exportLocation} / {exportFilename}</span>
        </div>
      </div>

      {/* Background execution callout */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', background: 'rgba(30, 41, 59, 0.3)', borderRadius: 8 }}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#60A5FA" strokeWidth="2">
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="16" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12.01" y2="8" />
        </svg>
        <span style={{ fontSize: 12, color: '#94A3B8' }}>
          You can keep working in Genie 3D while this export runs.
        </span>
      </div>

      <footer>
        <button
          type="button"
          onClick={onCancel}
          style={{
            padding: '10px 24px',
            borderRadius: 9,
            background: 'rgba(30, 41, 59, 0.6)',
            border: '1px solid rgba(51, 65, 85, 0.8)',
            color: '#CBD5E1',
            fontSize: 13,
            fontWeight: 500,
            cursor: 'pointer',
          }}
          onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(51, 65, 85, 0.7)')}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(30, 41, 59, 0.6)')}
        >
          Cancel
        </button>
      </footer>
    </div>
  );
};
