import { useLocation } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { pageClass } from '../components/classes.ts';
import { SettingsIcon } from '../components/icons.tsx';
import { useMasterDetailWide } from '../components/MasterDetail.tsx';
import { SubpageHeader } from '../components/SubpageHeader.tsx';
import { AreaStrings } from '../i18n/areas.tsx';
import { SettingsNav } from './SettingsNav.tsx';

/**
 * The landing page is one centred index, matching the other list sections. Choosing a row
 * opens that section's own page; at ≥1280 px the index stays beside it (two columns).
 */
export function SettingsIndex({ activePath }: { activePath?: string }) {
  return (
    <AreaStrings area="office">
      <div className={pageClass('standard', 'gap-6')}>
        <SettingsNav activePath={activePath} headingLevel="h1" />
      </div>
    </AreaStrings>
  );
}

/** Settings section page: index + section on desktop, section on smaller screens. */
export function SettingsPageLayout({
  title,
  icon,
  actions,
  children,
}: {
  title: string;
  icon?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const wide = useMasterDetailWide();
  const [leaving, setLeaving] = useState(false);
  const activePath = pathname.replace(/\/+$/u, '');
  return (
    <AreaStrings area="office">
      <div className={pageClass('standard', 'gap-6')}>
        <div className="grid gap-6 xl:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)] xl:items-start">
          {wide ? (
            <div className="min-w-0">
              <SettingsNav
                activePath={activePath}
                headingLevel="h2"
                titleSize="h1"
                onLeavingChange={setLeaving}
              />
            </div>
          ) : null}
          <div className="flex min-w-0 flex-col gap-4">
            <SubpageHeader
              backTo="/settings"
              backLabel={t('common.back')}
              icon={icon ?? <SettingsIcon />}
              title={title}
              actions={actions}
            />
            {leaving ? null : children}
          </div>
        </div>
      </div>
    </AreaStrings>
  );
}
