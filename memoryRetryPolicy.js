// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Determine if an error is retryable
 */
export function isRetryableError(error) {
  // Respect structured recoverability for AIResponseError
  if (error && error.name === "AIResponseError") {
    if (typeof error.recoverable === "boolean") {
      return error.recoverable;
    }
    // If code hints at truncation, treat as retryable
    if (error.code && String(error.code).toUpperCase().includes("TRUNCATION")) {
      return true;
    }
  }

  // Don't retry these error types
  const nonRetryableErrors = [
    "TokenWarningError", // User needs to select smaller range
    "InvalidProfileError", // Configuration issue
  ];

  if (nonRetryableErrors.includes(error?.name)) {
    return false;
  }

  // Don't retry validation errors
  if (
    error?.message &&
    (error.message.includes("Scene compilation failed") ||
      error.message.includes("Invalid memory result") ||
      error.message.includes("Invalid lorebook"))
  ) {
    return false;
  }

  // Retry AI response errors and network-related issues by default
  return true;
}
