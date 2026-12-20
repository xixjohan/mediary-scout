"use client";

import { StrmTaskFormModal, type StrmTaskStorageItem } from "./strm-task-form-modal";

export function StrmCreateTaskModal({
  storages,
  onClose,
  onSuccess,
}: {
  storages: StrmTaskStorageItem[];
  onClose: () => void;
  onSuccess: (name: string) => void;
}) {
  return <StrmTaskFormModal mode="create" storages={storages} onClose={onClose} onSuccess={onSuccess} />;
}
