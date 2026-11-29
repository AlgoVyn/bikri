import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonQuiet } from '../components/classes.ts';
import { Modal } from '../components/Modal.tsx';
import { ProductThumb, useFileUrl } from '../components/ProductThumb.tsx';

/**
 * Full product photo (screens/08: "photo click → full view / replace"). The image is
 * already square and 512 px, so the dialog shows it at its natural size on a wide
 * screen and scales it down on phones.
 */
export function ProductPhotoDialog({
  open,
  onOpenChange,
  name,
  imageKey,
  color,
  onEdit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  imageKey: string | null;
  color: unknown;
  /** Opens the edit form when the user may change the catalogue. */
  onEdit?: () => void;
}) {
  const { t } = useTranslation();
  const key = open ? imageKey : null;
  const url = useFileUrl(key);
  // Track the URL that failed so a new URL can try again without an effect.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = url !== null && failedUrl === url;
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={name} wide>
      <div className="flex flex-col items-center gap-4">
        {url && !failed ? (
          <img
            src={url}
            alt={t('products.photo_of', { name })}
            data-testid="product-photo-view"
            width={512}
            height={512}
            decoding="async"
            draggable={false}
            onError={() => setFailedUrl(url)}
            className="max-h-[60vh] w-auto max-w-full rounded-card border border-divider object-contain"
          />
        ) : (
          <ProductThumb name={name} imageKey={null} color={color} size="xl" />
        )}
        {onEdit ? (
          <button type="button" className={buttonQuiet} onClick={onEdit}>
            {t('products.edit_photo')}
          </button>
        ) : null}
      </div>
    </Modal>
  );
}
