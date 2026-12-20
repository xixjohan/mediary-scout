"use client";

import type { StrmTask } from "@media-track/workflow";
import { StrmTaskFormModal, type StrmTaskStorageItem } from "./strm-task-form-modal";

export interface EditStrmTaskModalProps {
  task: StrmTask;
  storages: StrmTaskStorageItem[];
  onClose: () => void;
  onSuccess: (updatedName: string) => void;
}

export function EditStrmTaskModal({ task, storages, onClose, onSuccess }: EditStrmTaskModalProps) {
  return <StrmTaskFormModal mode="edit" task={task} storages={storages} onClose={onClose} onSuccess={onSuccess} />;
}
