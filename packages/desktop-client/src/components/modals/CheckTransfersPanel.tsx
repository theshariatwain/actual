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
import { FinancialText } from '#components/FinancialText';
import { useDateFormat } from '#hooks/useDateFormat';
import { useFormat } from '#hooks/useFormat';
import { useLocale } from '#hooks/useLocale';

type Problem = Awaited<
  ReturnType<typeof send<'transactions-check-transfers'>>
>[number];
type Fix = Problem['fixes'][number];
type Side = Problem['transaction'];

type CheckTransfersPanelProps = {
  onClose: () => void;
  onLoadingChange: (isLoading: boolean) => void;
};

export function CheckTransfersPanel({
  onClose,
  onLoadingChange,
}: CheckTransfersPanelProps) {
  const { t } = useTranslation();
  const format = useFormat();
  const locale = useLocale();
  const dateFormat = useDateFormat() || 'MM/dd/yyyy';

  const [problems, setProblems] = useState<Problem[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    onLoadingChange(true);
    setProblems(await send('transactions-check-transfers', {}));
    onLoadingChange(false);
  }

  useEffect(() => {
    void load();
  }, []);

  async function onFix(problem: Problem, fix: Fix) {
    setError(null);
    onLoadingChange(true);
    try {
      await send('transactions-fix-transfer-problem', { key: problem.key, fix });
      setMessage(fixDoneMessage(fix));
    } catch (e) {
      setError((e as Error).message);
    }
    await load();
  }

  async function onDismiss(problem: Problem) {
    await send('transactions-dismiss-transfer-problem', { key: problem.key });
    setProblems(prev => prev?.filter(p => p !== problem) ?? null);
  }

  function formatDay(date: string) {
    return monthUtils.format(date, dateFormat, locale);
  }

  function describe(side: Side) {
    return side.imported_payee || side.notes || '';
  }

  function fixDoneMessage(fix: Fix) {
    switch (fix) {
      case 'merge':
        return t('Merged the duplicate into the transfer.');
      case 'link':
        return t('Linked the transfer.');
      case 'recreate':
        return t('Created the missing side of the transfer.');
      case 'unmark':
        return t('Changed it to an ordinary transaction.');
      case 'repair':
        return t('Repaired the link between both sides.');
      default:
        return t('Updated the other side to match.');
    }
  }

  function title(problem: Problem) {
    const account = problem.transaction.account_name;
    const target = problem.target_account_name ?? t('a deleted account');
    switch (problem.type) {
      case 'duplicate':
        return t('Likely duplicate in {{account}}', { account });
      case 'missing':
        return t('Other side missing: {{account}} → {{target}}', {
          account,
          target,
        });
      case 'self':
        return t('Transfer from {{account}} to itself', { account });
      case 'broken':
        return t('Broken link: {{account}} → {{target}}', {
          account,
          target,
        });
      case 'mismatch':
        return t('Sides don’t match: {{account}} → {{target}}', {
          account,
          target,
        });
      default:
        return problem.type satisfies never;
    }
  }

  function explanation(problem: Problem) {
    switch (problem.type) {
      case 'duplicate':
        return t(
          'Actual created this side of the transfer, and the bank’s own copy was imported next to it {{count}} days apart. Merging keeps the bank’s copy as the transfer.',
          { count: problem.dayDifference ?? 0 },
        );
      case 'missing':
        return problem.other
          ? t(
              'This is marked as a transfer, but its other side is gone. A matching transaction exists in the other account.',
            )
          : t('This is marked as a transfer, but its other side is gone.');
      case 'self':
        return t(
          'Money can’t be transferred from an account to itself. This usually comes from a rule running on the receiving account.',
        );
      case 'broken':
        return t(
          'The other side exists but isn’t linked back to this transaction.',
        );
      case 'mismatch': {
        const parts: string[] = [];
        if (problem.amountDifference) {
          parts.push(
            t('The amounts differ by {{amount}}.', {
              amount: format(Math.abs(problem.amountDifference), 'financial'),
            }),
          );
        }
        if (problem.dayDifference && problem.dayDifference > 7) {
          parts.push(
            t('The dates are {{count}} days apart.', {
              count: problem.dayDifference,
            }),
          );
        }
        return parts.join(' ');
      }
      default:
        return problem.type satisfies never;
    }
  }

  function fixLabel(problem: Problem, fix: Fix) {
    switch (fix) {
      case 'merge':
        return t('Merge');
      case 'link':
        return t('Link to the match');
      case 'recreate':
        return t('Recreate other side');
      case 'unmark':
        return t('Make ordinary');
      case 'repair':
        return t('Repair link');
      case 'keep-transaction':
        return t('Use {{account}}’s amount and date', {
          account: problem.transaction.account_name,
        });
      case 'keep-other':
        return t('Use {{account}}’s amount and date', {
          account: problem.other?.account_name ?? '',
        });
      default:
        return fix satisfies never;
    }
  }

  function renderSide(side: Side) {
    return (
      <View
        style={{ flexDirection: 'row', gap: 8, fontSize: 12, minWidth: 0 }}
      >
        <Text style={{ width: 90, flexShrink: 0 }}>{side.account_name}</Text>
        <Text style={{ width: 80, flexShrink: 0 }}>{formatDay(side.date)}</Text>
        <FinancialText style={{ width: 80, flexShrink: 0, textAlign: 'right' }}>
          {format(side.amount, 'financial')}
        </FinancialText>
        <Text
          style={{
            color: theme.pageTextSubdued,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {describe(side)}
        </Text>
      </View>
    );
  }

  return (
    <View style={{ gap: 12 }}>
      <Information>
        <Trans>
          Looks for transfers that went wrong in the last year: duplicates left
          by a late import, transfers whose other side is missing, and linked
          sides that don’t match. Nothing changes until you choose a fix, and
          each fix can be undone.
        </Trans>
      </Information>

      {message && (
        <Text style={{ color: theme.noticeTextLight }}>{message}</Text>
      )}
      {error && <Text style={{ color: theme.errorText }}>{error}</Text>}

      {problems && problems.length === 0 && (
        <Paragraph style={{ color: theme.pageTextSubdued }}>
          <Trans>No problems found. Your transfers look right.</Trans>
        </Paragraph>
      )}

      {problems && problems.length > 0 && (
        <View
          role="list"
          style={{
            maxHeight: '55vh',
            overflow: 'auto',
            border: `1px solid ${theme.tableBorder}`,
            borderRadius: 4,
          }}
        >
          {problems.map(problem => (
            <View
              role="listitem"
              key={problem.key}
              style={{
                gap: 6,
                padding: '10px 12px',
                borderBottom: `1px solid ${theme.tableBorder}`,
              }}
            >
              <Text style={{ fontWeight: 600 }}>{title(problem)}</Text>
              <Text style={{ fontSize: 12, color: theme.pageTextSubdued }}>
                {explanation(problem)}
              </Text>
              <View style={{ gap: 2 }}>
                {renderSide(problem.transaction)}
                {problem.other && renderSide(problem.other)}
              </View>
              <View
                style={{
                  flexDirection: 'row',
                  flexWrap: 'wrap',
                  gap: 8,
                  marginTop: 2,
                }}
              >
                {problem.fixes.map((fix, i) => (
                  <Button
                    key={fix}
                    variant={i === 0 ? 'primary' : 'normal'}
                    onPress={() => void onFix(problem, fix)}
                  >
                    {fixLabel(problem, fix)}
                  </Button>
                ))}
                <Button variant="bare" onPress={() => void onDismiss(problem)}>
                  <Trans>This is fine</Trans>
                </Button>
              </View>
            </View>
          ))}
        </View>
      )}

      <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
        <Button onPress={onClose}>
          <Trans>Close</Trans>
        </Button>
      </View>
    </View>
  );
}
