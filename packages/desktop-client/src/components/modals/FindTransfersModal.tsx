import React, { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Button } from '@actual-app/components/button';
import { Paragraph } from '@actual-app/components/paragraph';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { View } from '@actual-app/components/view';
import { send } from '@actual-app/core/platform/client/connection';
import * as monthUtils from '@actual-app/core/shared/months';

import { Information } from '#components/alerts';
import { CheckTransfersPanel } from '#components/modals/CheckTransfersPanel';
import { Modal, ModalCloseButton, ModalHeader } from '#components/common/Modal';
import { FinancialText } from '#components/FinancialText';
import { Checkbox } from '#components/forms';
import { useDateFormat } from '#hooks/useDateFormat';
import { useFormat } from '#hooks/useFormat';
import { useLocale } from '#hooks/useLocale';

type Candidate = Awaited<
  ReturnType<typeof send<'transactions-find-transfers'>>
>[number];

const WINDOW_OPTIONS = [2, 5, 10] as const;

type FindTransfersModalProps = {
  tab?: 'find' | 'check';
};

export function FindTransfersModal({
  tab: initialTab = 'find',
}: FindTransfersModalProps) {
  const { t } = useTranslation();
  const format = useFormat();
  const locale = useLocale();
  const dateFormat = useDateFormat() || 'MM/dd/yyyy';

  const [tab, setTab] = useState<'find' | 'check'>(initialTab);
  const [isCheckLoading, setIsCheckLoading] = useState(false);
  const [maxDays, setMaxDays] = useState<number>(5);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [isWorking, setIsWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function load(days: number) {
    setCandidates(null);
    const result = await send('transactions-find-transfers', {
      maxDays: days,
    });
    setCandidates(result);
    // Pre-select only the unambiguous suggestions.
    setSelected(
      new Set(
        result.filter(c => c.alternatives === 0).map(c => keyOf(c)),
      ),
    );
  }

  useEffect(() => {
    void load(maxDays);
  }, [maxDays]);

  function toggle(key: string) {
    const next = new Set(selected);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    setSelected(next);
  }

  async function onLink() {
    if (!candidates) return;
    setIsWorking(true);
    const pairs = candidates
      .filter(c => selected.has(keyOf(c)))
      .map(c => ({ fromId: c.from.id, toId: c.to.id }));
    const { linked, errors } = await send('transactions-link-transfers', {
      pairs,
    });
    setMessage(
      errors.length > 0
        ? t('Linked {{linked}} transfers. {{failed}} could not be linked.', {
            linked: linked.length,
            failed: errors.length,
          })
        : t('Linked {{linked}} transfers.', { linked: linked.length }),
    );
    setIsWorking(false);
    await load(maxDays);
  }

  async function onDismiss(candidate: Candidate) {
    await send('transactions-dismiss-transfer', {
      fromId: candidate.from.id,
      toId: candidate.to.id,
    });
    setCandidates(prev => prev?.filter(c => c !== candidate) ?? null);
    const next = new Set(selected);
    next.delete(keyOf(candidate));
    setSelected(next);
  }

  function formatDay(date: string) {
    return monthUtils.format(date, dateFormat, locale);
  }

  function describe(side: Candidate['from']) {
    return side.imported_payee || side.payee_name || side.notes || '';
  }

  return (
    <Modal
      name="find-transfers"
      isLoading={
        tab === 'find' ? candidates === null || isWorking : isCheckLoading
      }
      containerProps={{ style: { width: 760, maxWidth: '95vw' } }}
    >
      {({ state }) => (
        <>
          <ModalHeader
            title={tab === 'find' ? t('Find transfers') : t('Check transfers')}
            rightContent={<ModalCloseButton onPress={() => state.close()} />}
          />
          <View
            style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}
          >
            <Button
              variant={tab === 'find' ? 'primary' : 'normal'}
              onPress={() => setTab('find')}
            >
              <Trans>Find unlinked pairs</Trans>
            </Button>
            <Button
              variant={tab === 'check' ? 'primary' : 'normal'}
              onPress={() => setTab('check')}
            >
              <Trans>Check existing transfers</Trans>
            </Button>
          </View>
          {tab === 'check' ? (
            <CheckTransfersPanel
              onClose={() => state.close()}
              onLoadingChange={setIsCheckLoading}
            />
          ) : (
          <View style={{ gap: 12 }}>
            <Information>
              <Trans>
                These pairs have the same amount leaving one account and
                arriving in another within a few days, and neither is marked as
                a transfer yet. Linking keeps both transactions (with their
                imported details and cleared state) and turns them into one
                transfer.
              </Trans>
            </Information>

            <View
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}
            >
              <Text>
                <Trans>Dates up to</Trans>
              </Text>
              {WINDOW_OPTIONS.map(days => (
                <Button
                  key={days}
                  variant={days === maxDays ? 'primary' : 'normal'}
                  onPress={() => setMaxDays(days)}
                >
                  {t('{{count}} days apart', { count: days })}
                </Button>
              ))}
            </View>

            {message && (
              <Text style={{ color: theme.noticeTextLight }}>{message}</Text>
            )}

            {candidates && candidates.length === 0 && (
              <Paragraph style={{ color: theme.pageTextSubdued }}>
                <Trans>No unlinked transfer pairs found in the last year.</Trans>
              </Paragraph>
            )}

            {candidates && candidates.length > 0 && (
              <View
                role="list"
                style={{
                  maxHeight: '50vh',
                  overflow: 'auto',
                  border: `1px solid ${theme.tableBorder}`,
                  borderRadius: 4,
                }}
              >
                {candidates.map(candidate => {
                  const key = keyOf(candidate);
                  return (
                    <View
                      role="listitem"
                      key={key}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 10,
                        padding: '8px 10px',
                        borderBottom: `1px solid ${theme.tableBorder}`,
                      }}
                    >
                      <Checkbox
                        checked={selected.has(key)}
                        onChange={() => toggle(key)}
                        aria-label={t('Link this pair')}
                      />
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text>
                          <Text style={{ fontWeight: 600 }}>
                            {candidate.from.account_name}
                          </Text>{' '}
                          → {' '}
                          <Text style={{ fontWeight: 600 }}>
                            {candidate.to.account_name}
                          </Text>
                        </Text>
                        <Text
                          style={{ fontSize: 12, color: theme.pageTextSubdued }}
                        >
                          {formatDay(candidate.from.date)}{' '}
                          {describe(candidate.from)}
                          {'  ·  '}
                          {formatDay(candidate.to.date)}{' '}
                          {describe(candidate.to)}
                        </Text>
                        {candidate.alternatives > 0 && (
                          <Text
                            style={{ fontSize: 12, color: theme.warningText }}
                          >
                            {t(
                              'Best guess: {{count}} other transactions could also match.',
                              { count: candidate.alternatives },
                            )}
                          </Text>
                        )}
                      </View>
                      <FinancialText style={{ fontWeight: 600 }}>
                        {format(candidate.to.amount, 'financial')}
                      </FinancialText>
                      <Button
                        variant="bare"
                        onPress={() => void onDismiss(candidate)}
                      >
                        <Trans>Not a transfer</Trans>
                      </Button>
                    </View>
                  );
                })}
              </View>
            )}

            <View
              style={{
                flexDirection: 'row',
                justifyContent: 'flex-end',
                gap: 10,
              }}
            >
              <Button onPress={() => state.close()}>
                <Trans>Close</Trans>
              </Button>
              <Button
                variant="primary"
                isDisabled={selected.size === 0 || isWorking}
                onPress={() => void onLink()}
              >
                {t('Link {{count}} as transfers', { count: selected.size })}
              </Button>
            </View>
          </View>
          )}
        </>
      )}
    </Modal>
  );
}

function keyOf(candidate: Candidate) {
  return `${candidate.from.id}:${candidate.to.id}`;
}
