import { useEffect, useRef } from 'react';
import { Trans } from 'react-i18next';

import { Button } from '@actual-app/components/button';
import { Text } from '@actual-app/components/text';
import { View } from '@actual-app/components/view';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { send } from 'loot-core/platform/client/connection';

import { sync } from '@desktop-client/app/appSlice';
import { useMetadataPref } from '@desktop-client/hooks/useMetadataPref';
import { useDispatch } from '@desktop-client/redux';

export function BankImporterSyncButton() {
  const [fileId] = useMetadataPref('cloudFileId');
  const dispatch = useDispatch();
  const queryClient = useQueryClient();
  const queryKey = ['bank-importer', fileId];
  const status = useQuery({
    queryKey,
    queryFn: () => send('bank-importer', { action: 'status' }),
    enabled: !!fileId,
    retry: false,
    refetchInterval: query => (query.state.data === 'running' ? 5_000 : false),
  });
  const start = useMutation({
    mutationFn: async () => {
      const state = await send('bank-importer', { action: 'start' });
      if (!state) {
        throw new Error('Bank importer unavailable');
      }
      return state;
    },
    onSuccess: async state => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, state);
    },
  });

  const state = status.data;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && (state === 'succeeded' || state === 'failed')) {
      void dispatch(sync());
    }
    wasRunning.current = state === 'running';
  }, [dispatch, state]);

  if (!fileId || !state) {
    return null;
  }

  const isRunning = start.isPending || state === 'running';

  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 10,
        margin: 10,
      }}
    >
      <Button
        variant="primary"
        isDisabled={isRunning}
        onPress={() => start.mutate()}
      >
        {isRunning ? (
          <Trans>Syncing banks…</Trans>
        ) : (
          <Trans>Sync banks now</Trans>
        )}
      </Button>
      <Text role="status">
        {start.isError ? (
          <Trans>Could not start bank sync. Try again.</Trans>
        ) : status.isError ? (
          <Trans>Could not check bank sync status.</Trans>
        ) : state === 'failed' && !isRunning ? (
          <Trans>
            Bank sync finished with errors. Check the importer logs.
          </Trans>
        ) : state === 'succeeded' && !isRunning ? (
          <Trans>Bank sync complete.</Trans>
        ) : null}
      </Text>
    </View>
  );
}
