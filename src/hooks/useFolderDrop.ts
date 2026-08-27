"use client";

import { useState, useCallback, DragEvent } from "react";

interface UseFolderDropOptions {
  onDropFolder: (folderPath: string) => void | Promise<void>;
  disabled?: boolean;
}

export function useFolderDrop({ onDropFolder, disabled = false }: UseFolderDropOptions) {
  const [isDragging, setIsDragging] = useState(false);

  const onDragOver = useCallback(
    (e: DragEvent) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      if (!isDragging) setIsDragging(true);
    },
    [disabled, isDragging]
  );

  const onDragLeave = useCallback(
    (e: DragEvent) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      // Only set dragging to false when leaving the drop zone container entirely
      if (e.currentTarget.contains(e.relatedTarget as Node)) return;
      setIsDragging(false);
    },
    [disabled]
  );

  const onDrop = useCallback(
    async (e: DragEvent) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);

      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        const file = e.dataTransfer.files[0];
        // In Electron, File objects have an absolute .path property
        const droppedPath = (file as unknown as { path?: string }).path || file.name;
        if (droppedPath) {
          await onDropFolder(droppedPath);
        }
      }
    },
    [disabled, onDropFolder]
  );

  return {
    isDragging,
    dragHandlers: {
      onDragOver,
      onDragLeave,
      onDrop,
    },
  };
}
