import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useAppLanguage } from '../utils/localization';

export default function Modal({
  title,
  children,
  onClose,
  footer,
  variant = 'light',
  panelClassName = '',
  panelStyle,
  bodyClassName = '',
  bodyStyle
}) {
  const { t } = useAppLanguage();
  useEffect(() => {
    const handleEsc = (e) => {
      if (e.key === 'Escape') onClose();
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', handleEsc);
    };
  }, [onClose]);

  const isLight = variant === 'light';
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`modal-panel ${isLight ? 'modal-panel-light' : 'modal-panel-dark'} ${panelClassName}`.trim()}
        style={panelStyle}
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
      >
        <div className="modal-header">
          <h3 className="modal-title">{title}</h3>
          <button className="modal-close" onClick={onClose} type="button" aria-label={t('Close modal')}>
            <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
        <div className={`modal-body ${bodyClassName}`.trim()} style={bodyStyle}>
          {children}
        </div>
        {footer && (
          <div className="modal-footer">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
