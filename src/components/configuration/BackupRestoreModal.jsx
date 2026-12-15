import { useTranslation } from 'react-i18next';
import {
  formatBackupBytes,
  formatBackupTimestamp,
  formatDisplayPath,
} from '../../utils/backupConfig';
import { AlertCircleIcon, RevertIcon } from '../icons';
import Modal from '../ui/Modal';
import styles from './BackupRestoreModal.module.css';

function getReasonKey(reason, source) {
  if (source === 'external') return 'external';
  if (reason === 'auto' || reason === 'manual' || reason === 'pre-restore' || reason === 'pre-clear') {
    return reason;
  }
  return 'manual';
}

function BackupRestoreModal({
  isOpen,
  inspection,
  isRestoring = false,
  restoreError = '',
  onConfirm,
  onClose,
}) {
  const { t, i18n } = useTranslation();

  if (!isOpen || !inspection) {
    return null;
  }

  const reasonKey = getReasonKey(inspection.reason, inspection.source);
  const formattedDate = formatBackupTimestamp(inspection.createdAt, i18n.language);
  const showMissingFolderWarning =
    Boolean(inspection.summary?.hasFolderPath) && inspection.folderPathExists === false;

  const footer = (
    <div className={styles.footerWrap}>
      {restoreError && (
        <p className={styles.modalError} role="alert">
          {restoreError}
        </p>
      )}
      <div className={styles.footerBar}>
        <button
          type="button"
          className={styles.btnGhost}
          onClick={() => !isRestoring && onClose?.()}
          disabled={isRestoring}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={styles.btnPrimary}
          onClick={() => !isRestoring && onConfirm?.()}
          disabled={isRestoring}
          aria-busy={isRestoring ? 'true' : undefined}
        >
          <RevertIcon size={16} aria-hidden="true" />
          <span>
            {isRestoring
              ? t('config.data.backups.restoringButton')
              : t('config.data.backups.restoreConfirmButton')}
          </span>
        </button>
      </div>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!isRestoring) onClose?.();
      }}
      hideClose={isRestoring}
      closeOnBackdrop={!isRestoring}
      size="md"
      kicker={t('config.data.backups.restoreModalKicker')}
      title={t('config.data.backups.restoreModalTitle')}
      subtitle={inspection.source === 'external' ? inspection.fileName : undefined}
      truncateSubtitle={inspection.source === 'external'}
      footer={footer}
    >
      <div className={styles.container}>
        <div className={styles.metaStrip}>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>{t('config.data.backups.metaDateLabel')}</span>
            <span className={styles.metaValue}>{formattedDate}</span>
          </div>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>{t('config.data.backups.metaOriginLabel')}</span>
            <span className={styles.reasonBadge} data-reason={reasonKey}>
              {t(`config.data.backups.reasons.${reasonKey}`)}
            </span>
          </div>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>{t('config.data.backups.metaVersionLabel')}</span>
            <span className={styles.metaMono}>v{inspection.appVersion}</span>
          </div>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>{t('config.data.backups.metaSizeLabel')}</span>
            <span className={styles.metaMono}>{formatBackupBytes(inspection.sizeBytes)}</span>
          </div>
        </div>

        <div className={styles.metricsGrid}>
          <div className={styles.metricCard}>
            <span className={styles.metricLabel}>{t('config.data.backups.metricSeries')}</span>
            <strong className={styles.metricValue}>{inspection.summary?.seriesCount ?? 0}</strong>
          </div>
          <div className={styles.metricCard}>
            <span className={styles.metricLabel}>{t('config.data.backups.metricRatings')}</span>
            <strong className={styles.metricValue}>
              {inspection.summary?.episodeRatingsCount ?? 0}
            </strong>
          </div>
          <div className={styles.metricCard}>
            <span className={styles.metricLabel}>{t('config.data.backups.metricReviews')}</span>
            <strong className={styles.metricValue}>
              {inspection.summary?.seriesReviewsCount ?? 0}
            </strong>
          </div>
          <div className={styles.metricCard}>
            <span className={styles.metricLabel}>{t('config.data.backups.metricActivity')}</span>
            <strong className={styles.metricValue}>
              {inspection.summary?.recentActivityCount ?? 0}
            </strong>
          </div>
        </div>

        {(inspection.summary?.draftsCount ?? 0) > 0 && (
          <p className={styles.draftsHint}>
            {t('config.data.backups.draftsIncluded', {
              count: inspection.summary.draftsCount,
            })}
          </p>
        )}

        <div className={styles.callout} data-tone="info">
          <p className={styles.calloutText}>{t('config.data.backups.restoreSafetyNotice')}</p>
        </div>

        {showMissingFolderWarning && (
          <div className={styles.callout} data-tone="warning" role="note">
            <AlertCircleIcon size={16} className={styles.calloutIcon} aria-hidden="true" />
            <p className={styles.calloutText}>
              {t('config.data.backups.restoreMissingFolderWarning', {
                path: formatDisplayPath(inspection.summary.folderPath),
              })}
            </p>
          </div>
        )}
      </div>
    </Modal>
  );
}

export default BackupRestoreModal;
