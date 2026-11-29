import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import {
  PERMISSION_DESCRIPTORS,
  PermissionId,
  permissionManager,
  PermissionSnapshot,
  SUPPORTS_FULL_SCREEN_INTENT_TOGGLE,
  SUPPORTS_RESTRICTED_SETTINGS_GUIDE,
} from '../lib/permissionManager';

export function usePermissions(options?: { syncOnResume?: boolean }) {
  const syncOnResume = options?.syncOnResume ?? false;
  const [snapshot, setSnapshot] = useState<PermissionSnapshot>(() =>
    permissionManager.getSnapshot(),
  );

  useEffect(() => {
    return permissionManager.subscribe(setSnapshot);
  }, []);

  useEffect(() => {
    if (!syncOnResume) return;

    void permissionManager.refreshAll();
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void permissionManager.refreshAll();
      }
    });
    return () => sub.remove();
  }, [syncOnResume]);

  const togglePermission = useCallback(async (id: PermissionId) => {
    return permissionManager.requestPermission(id, {
      openSettingsIfGranted: true,
    });
  }, []);

  const openSettings = useCallback(async (id?: PermissionId) => {
    await permissionManager.openSystemSettings(id);
  }, []);

  const openAppDetailsSettings = useCallback(async () => {
    await permissionManager.openAppDetailsSettings();
  }, []);

  const refreshPermissions = useCallback(async () => {
    return permissionManager.refreshAll();
  }, []);

  const derived = useMemo(() => {
    const permissions = {
      microphone: snapshot.statuses.microphone === 'granted',
      notifications: snapshot.statuses.notifications === 'granted',
      fullScreenIntent:
        !SUPPORTS_FULL_SCREEN_INTENT_TOGGLE ||
        snapshot.statuses.fullScreenIntent === 'granted',
      exactAlarms: snapshot.statuses.exactAlarms === 'granted',
      batteryOptimization: snapshot.statuses.batteryOptimization === 'granted',
      overlay: snapshot.statuses.overlay === 'granted',
      bluetoothConnect: snapshot.statuses.bluetoothConnect === 'granted',
      camera: snapshot.statuses.camera === 'granted',
      accessibility: snapshot.statuses.accessibility === 'granted',
      notificationAccess: snapshot.statuses.notificationAccess === 'granted',
    };

    const requiredDescriptors = PERMISSION_DESCRIPTORS.filter(
      (d) => d.supported && d.required,
    );
    const optionalDescriptors = PERMISSION_DESCRIPTORS.filter(
      (d) => d.supported && !d.required,
    );

    const missingRequired = requiredDescriptors.filter(
      (d) => snapshot.statuses[d.id] !== 'granted',
    );
    const revokedPermissions = PERMISSION_DESCRIPTORS.filter(
      (d) => d.supported && snapshot.meta[d.id].revoked,
    );
    const degradedPermissions = PERMISSION_DESCRIPTORS.filter(
      (d) => d.supported && snapshot.statuses[d.id] === 'degraded',
    );
    const needsRestrictedSettingsGuide =
      SUPPORTS_RESTRICTED_SETTINGS_GUIDE &&
      snapshot.installSource?.isSideloaded === true &&
      (snapshot.statuses.accessibility !== 'granted' ||
        snapshot.statuses.notificationAccess !== 'granted');

    return {
      permissions,
      requiredDescriptors,
      optionalDescriptors,
      allRequiredGranted: missingRequired.length === 0,
      allRecommendedGranted:
        permissions.microphone &&
        permissions.notifications &&
        permissions.fullScreenIntent,
      missingRequired,
      revokedPermissions,
      degradedPermissions,
      needsRestrictedSettingsGuide,
    };
  }, [snapshot]);

  return {
    hydrated: snapshot.hydrated,
    statuses: snapshot.statuses,
    meta: snapshot.meta,
    busyKey: snapshot.busyKey,
    installSource: snapshot.installSource,
    supportsFullScreenIntentToggle: SUPPORTS_FULL_SCREEN_INTENT_TOGGLE,
    supportsRestrictedSettingsGuide: SUPPORTS_RESTRICTED_SETTINGS_GUIDE,
    ...derived,
    togglePermission,
    openSettings,
    openAppDetailsSettings,
    refreshPermissions,
  };
}
