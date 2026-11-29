#pragma once
#include <cstdint>
#include <cstring>

namespace cn5 {
inline bool disconnectSettled(uint32_t elapsedMs, bool oldLinkConnected) {
  return elapsedMs >= 150 && (!oldLinkConnected || elapsedMs >= 1500);
}
inline uint32_t retryDeadline(uint32_t now, bool authenticationFailed) {
  return now + (authenticationFailed ? 30000 : 2000);
}
inline bool due(uint32_t now, uint32_t deadline) {
  return deadline == 0 || static_cast<int32_t>(now - deadline) >= 0;
}
inline bool validNetwork(const char* ssid, size_t ssidCapacity,
                         const char* password, size_t passwordCapacity) {
  if (!memchr(ssid, 0, ssidCapacity) || !memchr(password, 0, passwordCapacity)) return false;
  const size_t s = strlen(ssid), p = strlen(password);
  if (!s || s > 32 || p > 64 || (p && p < 8)) return false;
  for (size_t i = 0; i < s; ++i) if (ssid[i] == '\n' || ssid[i] == '\r') return false;
  if (p == 64) {
    for (size_t i = 0; i < p; ++i)
      if (!((password[i] >= '0' && password[i] <= '9') ||
            (password[i] >= 'a' && password[i] <= 'f') ||
            (password[i] >= 'A' && password[i] <= 'F'))) return false;
  }
  return true;
}
// Only explicitly provisioned networks are candidates. Never trust an SSID prefix.
inline int chooseNetwork(bool homeVisible, bool preferredVisible, bool hasPreferred,
                         uint32_t now, uint32_t homeRetry, uint32_t preferredRetry) {
  if (hasPreferred && preferredVisible && due(now, preferredRetry)) return 1;
  if (homeVisible && due(now, homeRetry)) return 0;
  return -1;
}
inline bool mayScan(bool connected, bool usingPreferred, bool hasPreferred,
                    bool armed, bool otaInProgress) {
  return !armed && !otaInProgress && (!connected || (hasPreferred && !usingPreferred));
}
}
