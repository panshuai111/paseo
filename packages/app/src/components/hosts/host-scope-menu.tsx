import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import Server from "lucide-react-native/icons/server";
import Square from "lucide-react-native/icons/square";
import SquareCheck from "lucide-react-native/icons/square-check";
import { StyleSheet } from "react-native-unistyles";
import { DensityIcon } from "@/components/ui/density-icon";
import {
  MenuItem,
  MenuRoot,
  MenuSeparator,
  MenuSurface,
  MenuTrigger,
  type MenuTriggerState,
} from "@/components/ui/menu";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { HostStatusDot } from "@/components/host-status-dot";
import { HostTabList } from "./host-tab-list";
import type { HostProfile } from "@/types/host-connection";
import { useHosts } from "@/runtime/host-runtime";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";

export function useHostScope() {
  const { t } = useTranslation();
  const hosts = useHosts();
  const filters = useSidebarViewStore((state) => state.hostFilters);
  const selected = useMemo(
    () => hosts.filter((host) => filters.includes(host.serverId)),
    [filters, hosts],
  );
  const serverIds = useMemo(() => selected.map((host) => host.serverId), [selected]);
  let label = t("sidebar.display.hostFilter.all");
  if (selected.length === 1) {
    label = selected[0].label?.trim() || selected[0].serverId;
  } else if (selected.length > 1) {
    label = t("sidebar.display.hostFilter.selected", { total: selected.length });
  }
  return { hosts, serverIds, label };
}

export function HostScopeMenu({
  testID,
  variant = "filter",
}: {
  testID: string;
  variant?: "filter" | "sidebar";
}) {
  const { t } = useTranslation();
  const { hosts: registeredHosts, serverIds, label } = useHostScope();
  const order = useSidebarViewStore((state) => state.hostTabOrder);
  const hosts = useMemo(() => {
    if (!order.length) return registeredHosts;
    const rank = new Map(order.map((id, index) => [id, index]));
    return [...registeredHosts].sort(
      (a, b) => (rank.get(a.serverId) ?? order.length) - (rank.get(b.serverId) ?? order.length),
    );
  }, [registeredHosts, order]);
  const toggle = useSidebarViewStore((state) => state.toggleHostFilter);
  const clear = useSidebarViewStore((state) => state.clearHostFilters);
  if (hosts.length < 2) return null;

  const title = t("sidebar.display.hostFilter.label");
  const accessibilityLabel = `${title}, ${label}`;
  const triggerID = `${testID}-trigger`;
  return (
    <MenuRoot compactMode="sheet">
      {variant === "sidebar" ? (
        <SidebarHostTabs
          hosts={hosts}
          serverIds={serverIds}
          accessibilityLabel={accessibilityLabel}
          testID={testID}
        />
      ) : (
        <MenuTrigger
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          style={filterTriggerStyle}
          testID={triggerID}
        >
          <DensityIcon icon={Server} size="xs" color="foregroundMuted" />
          <Text style={styles.label} numberOfLines={1}>
            {label}
          </Text>
          <DensityIcon icon={ChevronDown} size="xs" color="foregroundMuted" />
        </MenuTrigger>
      )}
      <MenuSurface align="start" width={248} sheetTitle={title} testID={`${testID}-options`}>
        <MenuItem
          selected={serverIds.length === 0}
          closeOnSelect={false}
          onSelect={clear}
          leading={allHostsIcon}
          testID={`${testID}-all`}
        >
          {t("sidebar.display.hostFilter.all")}
        </MenuItem>
        <MenuSeparator />
        {hosts.map((host) => (
          <HostScopeOption
            key={host.serverId}
            serverId={host.serverId}
            label={host.label?.trim() || host.serverId}
            selected={serverIds.includes(host.serverId)}
            onToggle={toggle}
            testID={testID}
          />
        ))}
      </MenuSurface>
    </MenuRoot>
  );
}

const allHostsIcon = <DensityIcon icon={Server} size="xs" color="foregroundMuted" />;
const checkedIcon = <DensityIcon icon={SquareCheck} size="sm" color="foreground" />;
const uncheckedIcon = <DensityIcon icon={Square} size="sm" color="foregroundMuted" />;

function SidebarHostTabs({
  hosts,
  serverIds,
  accessibilityLabel,
  testID,
}: Pick<ReturnType<typeof useHostScope>, "hosts" | "serverIds"> & {
  accessibilityLabel: string;
  testID: string;
}) {
  const { t } = useTranslation();
  const localId = useLocalDaemonServerId();
  const select = useSidebarViewStore((state) => state.selectHostFilter);
  const clear = useSidebarViewStore((state) => state.clearHostFilters);
  const setHostTabOrder = useSidebarViewStore((state) => state.setHostTabOrder);
  const onReorder = useCallback(
    (next: HostProfile[]) => {
      setHostTabOrder(next.map((host) => host.serverId));
    },
    [setHostTabOrder],
  );
  const renderTab = useCallback(
    (host: HostProfile, drag?: () => void) => {
      const title = host.label.trim() || host.serverId;
      const label =
        host.appearance.shortLabel ||
        (host.serverId === localId ? t("settings.hostPicker.local") : title);
      return (
        <MachineTab
          serverId={host.serverId}
          title={title}
          label={label}
          selected={serverIds.includes(host.serverId)}
          onSelect={select}
          onLongPress={drag}
          testID={`${testID}-tab-${host.serverId}`}
        />
      );
    },
    [localId, select, serverIds, t, testID],
  );

  return (
    <View style={styles.row}>
      <View
        style={styles.tabList}
        accessibilityRole="tablist"
        accessibilityLabel={t("sidebar.display.hostFilter.label")}
      >
        <HostTab
          title={t("sidebar.display.hostFilter.all")}
          label={t("sidebar.display.hostFilter.allShort")}
          selected={serverIds.length === 0}
          onPress={clear}
          testID={`${testID}-tab-all`}
        />
        <HostTabList
          hosts={hosts}
          activeId={serverIds.length === 1 ? serverIds[0] : null}
          onReorder={onReorder}
          renderTab={renderTab}
        />
      </View>
      <MenuTrigger
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        style={moreTriggerStyle}
        testID={`${testID}-trigger`}
      >
        {serverIds.length > 1 ? <Text style={styles.count}>{serverIds.length}</Text> : null}
        <DensityIcon icon={Ellipsis} size="sm" color="foregroundMuted" />
      </MenuTrigger>
    </View>
  );
}

function MachineTab({
  serverId,
  onSelect,
  ...tab
}: {
  serverId: string;
  onLongPress?: () => void;
  onSelect: (id: string) => void;
  title: string;
  label: string;
  selected: boolean;
  testID: string;
}) {
  const onPress = useCallback(() => onSelect(serverId), [onSelect, serverId]);
  return <HostTab {...tab} onPress={onPress} />;
}

function HostTab({
  label,
  title,
  selected,
  onPress,
  onLongPress,
  testID,
}: {
  label: string;
  title: string;
  selected: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  testID: string;
}) {
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  return (
    <Tooltip delayDuration={350}>
      <TooltipTrigger asChild>
        <View collapsable={false}>
          <Button
            variant="ghost"
            size="sm"
            style={styles.tab}
            textStyle={selected ? styles.activeLabel : styles.tabLabel}
            accessibilityRole="tab"
            accessibilityLabel={title}
            accessibilityState={accessibilityState}
            aria-selected={selected}
            numberOfLines={1}
            onPress={onPress}
            onLongPress={onLongPress}
            testID={testID}
          >
            {label}
          </Button>
          {selected ? <View pointerEvents="none" style={styles.indicator} /> : null}
        </View>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={6}>
        <Text style={styles.tooltipText}>{title}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function moreTriggerStyle({ hovered, pressed, open }: MenuTriggerState) {
  return [styles.more, (hovered || pressed || open) && styles.highlight];
}

function filterTriggerStyle({ hovered, pressed, open }: MenuTriggerState) {
  return [styles.trigger, (hovered || pressed || open) && styles.highlight];
}

function HostScopeOption({
  serverId,
  label,
  selected,
  onToggle,
  testID,
}: {
  serverId: string;
  label: string;
  selected: boolean;
  onToggle: (serverId: string) => void;
  testID: string;
}) {
  const onSelect = useCallback(() => onToggle(serverId), [onToggle, serverId]);
  const status = useMemo(
    () => (
      <View testID={`${testID}-status-${serverId}`}>
        <HostStatusDot serverId={serverId} />
      </View>
    ),
    [serverId, testID],
  );
  return (
    <MenuItem
      selected={selected}
      closeOnSelect={false}
      leading={selected ? checkedIcon : uncheckedIcon}
      trailing={status}
      onSelect={onSelect}
      testID={`${testID}-item-${serverId}`}
    >
      {label}
    </MenuItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
  },
  tabList: { flexDirection: "row", flex: 1, minWidth: 0, alignItems: "center" },
  tab: { minHeight: 32, maxWidth: 104, paddingHorizontal: theme.spacing[2] },
  activeLabel: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontWeight: "600",
    fontSize: theme.fontSize.sm,
  },
  tabLabel: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  tooltipText: { color: theme.colors.popoverForeground, fontSize: theme.fontSize.base },
  indicator: {
    position: "absolute",
    alignSelf: "center",
    bottom: 0,
    height: 2,
    width: 18,
    borderRadius: 1,
    backgroundColor: theme.colors.accent,
  },
  more: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minWidth: 32,
    minHeight: 32,
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  count: { color: theme.colors.accent, fontSize: theme.fontSize.sm },
  trigger: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minHeight: 32,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  highlight: { backgroundColor: theme.colors.interactionHighlight },
  label: { flexShrink: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
}));
