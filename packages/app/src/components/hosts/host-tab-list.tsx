import { useCallback, useLayoutEffect, useRef, type ReactElement } from "react";
import type { FlatList } from "react-native-gesture-handler";
import DraggableFlatList, {
  type DragEndParams,
  type RenderItemParams,
} from "react-native-draggable-flatlist";
import { StyleSheet } from "react-native-unistyles";
import type { HostProfile } from "@/types/host-connection";

export interface HostTabListProps {
  hosts: HostProfile[];
  activeId: string | null;
  onReorder: (hosts: HostProfile[]) => void;
  renderTab: (host: HostProfile, drag?: () => void) => ReactElement;
}

const hostKey = (host: HostProfile) => host.serverId;

export function HostTabList({ hosts, activeId, onReorder, renderTab }: HostTabListProps) {
  const list = useRef<FlatList<HostProfile>>(null);
  const activeIndex = hosts.findIndex((host) => host.serverId === activeId);
  const reveal = useCallback(() => {
    if (activeIndex >= 0)
      list.current?.scrollToIndex({ index: activeIndex, animated: false, viewPosition: 0.5 });
  }, [activeIndex]);
  useLayoutEffect(reveal, [reveal]);
  const revealEstimate = useCallback(
    ({ averageItemLength, index }: { averageItemLength: number; index: number }) => {
      // Let the list mount the target cell before the next content-size update.
      list.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
    },
    [],
  );
  const render = useCallback(
    ({ item, drag }: RenderItemParams<HostProfile>) => renderTab(item, drag),
    [renderTab],
  );
  const onDragEnd = useCallback(
    ({ data, from, to }: DragEndParams<HostProfile>) => {
      if (from !== to) onReorder(data);
    },
    [onReorder],
  );
  return (
    <DraggableFlatList
      ref={list}
      data={hosts}
      horizontal
      keyExtractor={hostKey}
      renderItem={render}
      containerStyle={styles.container}
      showsHorizontalScrollIndicator={false}
      initialNumToRender={hosts.length}
      onDragEnd={onDragEnd}
      onLayout={reveal}
      onContentSizeChange={reveal}
      onScrollToIndexFailed={revealEstimate}
    />
  );
}

const styles = StyleSheet.create(() => ({
  container: { flex: 1, minWidth: 0 },
}));
