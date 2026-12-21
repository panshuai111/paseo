import { useCallback, useLayoutEffect, useRef } from "react";
import { ScrollView } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { SortableInlineList } from "@/components/sortable-inline-list";
import type { DraggableRenderItemInfo } from "@/components/draggable-list.types";
import type { HostProfile } from "@/types/host-connection";
import type { HostTabListProps } from "./host-tab-list";

const hostKey = (host: HostProfile) => host.serverId;

export function HostTabList({ hosts, activeId, onReorder, renderTab }: HostTabListProps) {
  const activeTab = useRef<HTMLDivElement>(null);
  const reveal = useCallback(() => {
    if (isWeb) activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);
  useLayoutEffect(reveal, [activeId, hosts, reveal]);
  const render = useCallback(
    ({ item }: DraggableRenderItemInfo<HostProfile>) =>
      isWeb ? (
        <div ref={item.serverId === activeId ? activeTab : undefined}>{renderTab(item)}</div>
      ) : (
        renderTab(item)
      ),
    [activeId, renderTab],
  );
  return (
    <ScrollView
      horizontal
      style={styles.scroll}
      showsHorizontalScrollIndicator={false}
      onLayout={reveal}
      onContentSizeChange={reveal}
    >
      <SortableInlineList
        data={hosts}
        keyExtractor={hostKey}
        renderItem={render}
        onDragEnd={onReorder}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create(() => ({
  scroll: { flex: 1, minWidth: 0 },
}));
