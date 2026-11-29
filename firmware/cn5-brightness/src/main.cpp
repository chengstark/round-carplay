#include <Arduino.h>
#include <ArduinoOTA.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>
#include <cstring>
#include <atomic>
#include "wifi_selection.h"

// DIRECT GPIO ONLY. LOW presses; open-drain HIGH releases. No PC817/relay driver.
static_assert(D4 == 6 && D5 == 7, "Select the XIAO ESP32C3 board");
constexpr uint8_t kLeftPin = D4, kRightPin = D5;
constexpr uint32_t kArmTimeoutMs = 30000, kReleaseMs = 200;
constexpr uint32_t kMaxHoldMs = 12000;
constexpr char kHostname[] = "cn5-brightness";
enum class Transport { None, Serial, Http };
enum class ActiveHold { None, Left, Right };
struct WifiConfig { char ssid[33]; char password[65]; char token[65]; };
WifiConfig config = {};
// Separate NVS key preserves the original v5 home credentials and OTA token.
struct PreferredNetwork { char ssid[33]; char password[65]; };
PreferredNetwork preferred = {};
bool hasPreferred = false, usingPreferred = false, scanPending = false, joinPending = false;
bool beginPending = false;
uint32_t scanAt = 0, joinAt = 0, homeRetryAt = 0, preferredRetryAt = 0;
uint32_t joinAttempts = 0, joinTimeouts = 0;
uint32_t lastJoinFailureReason = 0;
uint32_t scanAttempts = 0, scanFailures = 0;
int lastScanStatus = WIFI_SCAN_FAILED, lastScanCount = 0;
bool lastPreferredVisible = false, lastHomeVisible = false;
int lastBeginStatus = WL_IDLE_STATUS;
std::atomic<uint32_t> lastDisconnectReason{0};
constexpr uint32_t kJoinTimeoutMs = 10000, kPreferredCheckMs = 10000, kScanRetryMs = 3000;
// Matches the managed 2.4 GHz AP profile in deploy/pi/network.py.
constexpr uint8_t kCarplayChannel = 6;
WebServer server(80);
bool configured = false, armed = false, wasConnected = false, hadSerial = false;
bool otaInProgress = false;
Transport armedBy = Transport::None;
ActiveHold activeHold = ActiveHold::None;
uint32_t armedAt = 0, holdStartedAt = 0;
char command[512] = {};
size_t commandLength = 0;
bool commandOverflow = false;

void allOff() {
  digitalWrite(kLeftPin, HIGH);
  digitalWrite(kRightPin, HIGH);
}
void disarm() {
  allOff();
  activeHold = ActiveHold::None;
  armed = false;
  armedBy = Transport::None;
}
bool armValid(Transport source) {
  return armed && armedBy == source &&
         static_cast<uint32_t>(millis() - armedAt) < kArmTimeoutMs;
}
void arm(Transport source) {
  disarm(); armed = true; armedBy = source; armedAt = millis();
}
void serialStatus() {
  Serial.printf("%s; mode=DIRECT_OPEN_DRAIN; D4/GPIO6=%s; D5/GPIO7=%s; pulse=100 ms; max_hold=12000 ms; software state only\n",
                armed ? "ARMED" : "DISARMED",
                activeHold == ActiveHold::Left ? "PRESSED" : "RELEASED",
                activeHold == ActiveHold::Right ? "PRESSED" : "RELEASED");
  Serial.printf("WIFI: %s; IP=%s; hostname=%s.local\n",
                WiFi.status() == WL_CONNECTED ? "CONNECTED" : (configured ? "CONNECTING" : "NOT_CONFIGURED"),
                WiFi.status() == WL_CONNECTED ? WiFi.localIP().toString().c_str() : "none", kHostname);
}
String hexText(const char* text) {
  constexpr char digits[] = "0123456789abcdef";
  String result;
  while (*text) { const uint8_t ch = *text++; result += digits[ch >> 4]; result += digits[ch & 15]; }
  return result;
}
String statusJson() {
  return String("{\"firmware\":\"v5\",\"mode\":\"DIRECT_OPEN_DRAIN\",\"ota\":true,\"uptime_ms\":") +
    millis() + ",\"armed\":" +
    (armed ? "true" : "false") + ",\"left\":\"" +
    (activeHold == ActiveHold::Left ? "PRESSED" : "RELEASED") + "\",\"right\":\"" +
    (activeHold == ActiveHold::Right ? "PRESSED" : "RELEASED") + "\"," +
    "\"software_state_only\":true,\"wifi_connected\":" +
    (WiFi.status() == WL_CONNECTED ? "true" : "false") +
    ",\"ip\":\"" + WiFi.localIP().toString() +
    "\",\"build\":\"v5.1.4-dual-wifi\",\"network_schema\":2,\"preferred_configured\":" +
    (hasPreferred ? "true" : "false") + ",\"network_role\":\"" +
    (usingPreferred ? "preferred" : "home") + "\",\"ssid_hex\":\"" +
    hexText(WiFi.SSID().c_str()) + "\",\"preferred_ssid_hex\":\"" +
    hexText(hasPreferred ? preferred.ssid : "") + "\",\"wifi_join_attempts\":" +
    joinAttempts + ",\"wifi_join_timeouts\":" + joinTimeouts +
    ",\"wifi_last_begin_status\":" + lastBeginStatus +
    ",\"wifi_last_join_failure_reason\":" + lastJoinFailureReason +
    ",\"wifi_last_disconnect_reason\":" + lastDisconnectReason.load(std::memory_order_relaxed) +
    ",\"wifi_scan_attempts\":" + scanAttempts + ",\"wifi_scan_failures\":" + scanFailures +
    ",\"wifi_scan_status\":" + lastScanStatus + ",\"wifi_scan_count\":" + lastScanCount +
    ",\"wifi_preferred_seen\":" + (lastPreferredVisible ? "true" : "false") +
    ",\"wifi_home_seen\":" + (lastHomeVisible ? "true" : "false") +
    ",\"wifi_scan_pending\":" + (scanPending ? "true" : "false") +
    ",\"wifi_begin_pending\":" + (beginPending ? "true" : "false") +
    ",\"wifi_join_pending\":" + (joinPending ? "true" : "false") +
    ",\"ota_in_progress\":" + (otaInProgress ? "true" : "false") + "}";
}
bool press(uint8_t pin, uint32_t duration, Transport source) {
  if ((duration != 100 && duration != 2000 && duration != 20000) ||
      otaInProgress || activeHold != ActiveHold::None || !armValid(source)) {
    disarm(); return false;
  }
  allOff();
  digitalWrite(pin, LOW);
  const uint32_t start = millis();
  // No HTTP parsing or blocking network work while a pin is LOW.
  while (static_cast<uint32_t>(millis() - start) < duration) {
    if ((source == Transport::Http && WiFi.status() != WL_CONNECTED) ||
        (source == Transport::Serial && !Serial)) {
      disarm(); return false;
    }
    delay(1);
  }
  allOff(); delay(kReleaseMs); return true;
}
bool startHold(ActiveHold hold, Transport source) {
  if (hold == ActiveHold::None || otaInProgress || !armValid(source)) {
    disarm();
    return false;
  }
  allOff();
  activeHold = hold;
  holdStartedAt = millis();
  digitalWrite(hold == ActiveHold::Left ? kLeftPin : kRightPin, LOW);
  return true;
}
int hexValue(char ch) {
  if (ch >= '0' && ch <= '9') return ch - '0';
  if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
  if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
  return -1;
}
bool decodeHex(const char* text, char* out, size_t capacity) {
  if (!strcmp(text, "-")) { out[0] = 0; return true; }
  size_t length = strlen(text);
  if (length % 2 || length / 2 >= capacity) return false;
  for (size_t i = 0; i < length; i += 2) {
    int a = hexValue(text[i]), b = hexValue(text[i + 1]);
    if (a < 0 || b < 0 || (a == 0 && b == 0)) return false;
    out[i / 2] = static_cast<char>((a << 4) | b);
  }
  out[length / 2] = 0; return true;
}
bool validConfig(const WifiConfig& value) {
  if (!cn5::validNetwork(value.ssid, sizeof(value.ssid), value.password, sizeof(value.password)) ||
      !memchr(value.token, 0, sizeof(value.token))) return false;
  if (strlen(value.token) != 64) return false;
  for (char ch : value.token) { if (ch && hexValue(ch) < 0) return false; }
  return true;
}
void connectNetwork(bool usePreferred) {
  disarm();
  ArduinoOTA.end(); server.stop(); MDNS.end(); wasConnected = false;
  WiFi.scanDelete(); scanPending = false;
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setHostname(kHostname);
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(false, false);
  usingPreferred = usePreferred;
  // STA_DISCONNECTED is asynchronous. Wait for the old link to settle before
  // beginning the new join; a stale WL_CONNECTED must not cancel its deadline.
  joinAt = millis(); beginPending = true; joinPending = false;
  if (Serial) Serial.printf("WIFI: joining saved %s profile; outputs RELEASED; DISARMED\n",
                            usePreferred ? "preferred" : "home");
}
void beginWifi() { connectNetwork(hasPreferred); }

void maintainWifi() {
  const uint32_t now = millis();
  const bool connected = WiFi.status() == WL_CONNECTED;
  if (beginPending) {
    if (!cn5::disconnectSettled(now - joinAt, connected)) return;
    lastBeginStatus = WiFi.begin(usingPreferred ? preferred.ssid : config.ssid,
                                usingPreferred ? preferred.password : config.password);
    ++joinAttempts; joinAt = millis(); joinPending = true; beginPending = false;
    return;
  }
  if (connected) joinPending = false;
  if (!configured || !cn5::mayScan(connected, usingPreferred, hasPreferred, armed, otaInProgress)) return;
  if (!connected && joinPending) {
    if (static_cast<uint32_t>(now - joinAt) < kJoinTimeoutMs) return;
    ++joinTimeouts;
    // A visible hotspot with stale credentials must not starve the home network.
    lastJoinFailureReason = lastDisconnectReason.load(std::memory_order_relaxed);
    const bool authenticationFailed = WiFi.status() == WL_CONNECT_FAILED ||
      lastJoinFailureReason == WIFI_REASON_AUTH_FAIL ||
      lastJoinFailureReason == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT ||
      lastJoinFailureReason == WIFI_REASON_HANDSHAKE_TIMEOUT;
    if (usingPreferred) preferredRetryAt = cn5::retryDeadline(now, authenticationFailed);
    else homeRetryAt = now + 10000;
    disarm(); WiFi.disconnect(false, false); joinPending = false;
  }
  if (scanPending) {
    const int16_t count = WiFi.scanComplete();
    lastScanStatus = count;
    if (count == WIFI_SCAN_RUNNING && static_cast<uint32_t>(now - scanAt) < 15000) return;
    bool homeVisible = false, preferredVisible = false;
    for (int16_t i = 0; i < count; ++i) {
      const String ssid = WiFi.SSID(i);
      if (ssid == config.ssid) homeVisible = true;
      if (hasPreferred && ssid == preferred.ssid) preferredVisible = true;
    }
    lastScanCount = count; lastPreferredVisible = preferredVisible; lastHomeVisible = homeVisible;
    if (count < 0) ++scanFailures;
    WiFi.scanDelete(); scanPending = false;
    const int selected = cn5::chooseNetwork(homeVisible, preferredVisible, hasPreferred,
                                             now, homeRetryAt, preferredRetryAt);
    if (selected >= 0 && (!connected || (selected == 1 && !usingPreferred)))
      connectNetwork(selected == 1);
    return;
  }
  const uint32_t interval = connected ? kPreferredCheckMs : kScanRetryMs;
  if (static_cast<uint32_t>(now - scanAt) < interval) return;
  scanAt = now;
  ++scanAttempts;
  // Probe the known preferred SSID while remaining on home Wi-Fi. Directed
  // probes also find a hotspot whose beacon omits its SSID during startup.
  // Scanning all channels while associated can exceed this Arduino core's
  // scan deadline (20 * dwell time). The Pi AP has a known fixed channel;
  // probing it directly avoids repeatedly discarding late scan results.
  const int16_t result = WiFi.scanNetworks(true, true, false, 300,
                                          connected ? kCarplayChannel : 0,
                                          connected ? preferred.ssid : nullptr);
  lastScanStatus = result;
  if (result == WIFI_SCAN_FAILED) ++scanFailures;
  scanPending = result == WIFI_SCAN_RUNNING || result >= 0;
}
void provision(char* line) {
  disarm();
  char* context = nullptr;
  char* ssid = strtok_r(line, " ", &context);
  char* password = strtok_r(nullptr, " ", &context);
  char* token = strtok_r(nullptr, " ", &context);
  WifiConfig next = {};
  if (!ssid || !password || !token || strtok_r(nullptr, " ", &context) ||
      !decodeHex(ssid, next.ssid, sizeof(next.ssid)) ||
      !decodeHex(password, next.password, sizeof(next.password)) ||
      strlen(token) != 64) {
    Serial.println("PROVISION: invalid configuration; DISARMED"); return;
  }
  memcpy(next.token, token, 64);
  if (!validConfig(next)) { Serial.println("PROVISION: invalid configuration; DISARMED"); return; }
  Preferences prefs;
  if (!prefs.begin("cn5-wifi", false)) { Serial.println("PROVISION: storage unavailable"); return; }
  const size_t written = prefs.putBytes("config", &next, sizeof(next));
  prefs.end();
  if (written != sizeof(next)) { Serial.println("PROVISION: storage failed"); return; }
  ArduinoOTA.end(); server.stop(); MDNS.end(); wasConnected = false;
  WiFi.disconnect(false, false);
  config = next; configured = true;
  memset(&next, 0, sizeof(next));
  beginWifi();
  Serial.println("PROVISION: saved; connecting; both outputs RELEASED; DISARMED");
}
void showHelp() {
  Serial.println("CN5 brightness bench test v5 DIRECT_OPEN_DRAIN (Wi-Fi + USB + OTA)");
  Serial.println("DIRECT GPIO ONLY: press=LOW; idle=RELEASED; internal pulls disabled");
  Serial.println("ARM: enable manual tests for 30 seconds; LEFT / RIGHT: 100 ms press");
  Serial.println("LEFT2S / RIGHT2S: 2000 ms diagnostic press, then automatic release");
  Serial.println("LEFT20S / RIGHT20S: continuous 20000 ms press, then automatic release");
  Serial.println("LEFT_START / RIGHT_START: hold until OFF, capped at 12000 ms");
  Serial.println("OFF: release and disarm; STATUS: software state + Wi-Fi IP; HELP: this text");
  Serial.println("PROVISION <SSID-hex> <password-hex-or-dash> <64-hex-token>: USB-only Wi-Fi setup");
  Serial.println("Wi-Fi v5.1: saved preferred Pi hotspot, automatic home fallback; no prefix-based enrollment");
  Serial.println("Wi-Fi: authenticated status, command, and OTA update; no automatic presses");
}
void serialCommand(char* value) {
  if (otaInProgress) { disarm(); Serial.println("OTA update in progress; command rejected; DISARMED"); return; }
  if (!strncmp(value, "PROVISION ", 10)) { provision(value + 10); return; }
  if (!strcmp(value, "OFF")) {
    disarm(); Serial.println("OFF: both outputs RELEASED; DISARMED");
  } else if (!strcmp(value, "ARM")) {
    arm(Transport::Serial);
    Serial.println("ARMED for 30 seconds. Outputs remain RELEASED until an explicit press command.");
  } else if (!strcmp(value, "STATUS")) { serialStatus();
  } else if (!strcmp(value, "HELP")) { showHelp();
  } else if (!strcmp(value, "LEFT_START") || !strcmp(value, "RIGHT_START")) {
    if (startHold(value[0] == 'L' ? ActiveHold::Left : ActiveHold::Right, Transport::Serial))
      Serial.printf("%s: holding; OFF releases; automatic release at 12000 ms\n", value);
    else Serial.println("DISARMED. Send ARM first; hold not started.");
  } else if (!strcmp(value, "LEFT") || !strcmp(value, "RIGHT") ||
             !strcmp(value, "LEFT2S") || !strcmp(value, "RIGHT2S") ||
             !strcmp(value, "LEFT20S") || !strcmp(value, "RIGHT20S")) {
    const uint32_t duration = strstr(value, "20S") ? 20000 : (strstr(value, "2S") ? 2000 : 100);
    if (press(value[0] == 'L' ? kLeftPin : kRightPin, duration, Transport::Serial))
      Serial.printf("%s: %lu ms press complete; both outputs RELEASED\n", value, static_cast<unsigned long>(duration));
    else Serial.println("DISARMED. Send ARM first; no completed press.");
  } else {
    disarm(); Serial.println("Unknown command: both outputs RELEASED; DISARMED. Send HELP.");
  }
}
void respond(int status, const String& body) {
  server.sendHeader("Cache-Control", "no-store");
  server.send(status, "application/json", body);
}
bool tokenMatches() {
  const String actual = server.header("Authorization");
  const String expected = String("Bearer ") + config.token;
  uint8_t diff = actual.length() == expected.length() ? 0 : 1;
  for (size_t i = 0; i < expected.length(); ++i)
    diff |= static_cast<uint8_t>(expected[i] ^ (i < actual.length() ? actual[i] : 0));
  return configured && !diff;
}
bool authorized() {
  if (tokenMatches()) return true;
  respond(401, "{\"error\":\"unauthorized\"}"); return false;
}
void httpPreferredNetwork() {
  if (!authorized()) return;
  if (otaInProgress) { respond(423, "{\"error\":\"OTA update in progress\"}"); return; }
  disarm();
  if (server.args() != 2 || !server.hasArg("ssid") || !server.hasArg("password")) {
    respond(400, "{\"error\":\"ssid and password fields required\"}"); return;
  }
  const String ssid = server.arg("ssid"), password = server.arg("password");
  PreferredNetwork next = {};
  if (ssid.length() > 32 || password.length() > 64 || !ssid.length() || password.length() < 8 ||
      strlen(ssid.c_str()) != ssid.length() || strlen(password.c_str()) != password.length()) {
    respond(400, "{\"error\":\"invalid preferred network\"}"); return;
  }
  memcpy(next.ssid, ssid.c_str(), ssid.length());
  memcpy(next.password, password.c_str(), password.length());
  if (!cn5::validNetwork(next.ssid, sizeof(next.ssid), next.password, sizeof(next.password)) ||
      !strcmp(next.ssid, config.ssid)) {
    respond(400, "{\"error\":\"invalid preferred network\"}"); return;
  }
  Preferences prefs;
  if (!prefs.begin("cn5-wifi", false)) { respond(503, "{\"error\":\"storage unavailable\"}"); return; }
  const size_t written = prefs.putBytes("preferred", &next, sizeof(next)); prefs.end();
  if (written != sizeof(next)) { respond(503, "{\"error\":\"storage failed\"}"); return; }
  preferred = next; hasPreferred = true; preferredRetryAt = 0;
  scanAt = millis() - kPreferredCheckMs;
  memset(&next, 0, sizeof(next));
  respond(200, statusJson());
}
void httpCommand() {
  if (!authorized()) return;
  if (otaInProgress) { disarm(); respond(423, "{\"error\":\"OTA update in progress\"}"); return; }
  if (server.args() != 1 || !server.hasArg("command")) {
    disarm(); respond(400, "{\"error\":\"one command field required\"}"); return;
  }
  const String value = server.arg("command");
  if (value == "OFF") disarm();
  else if (value == "ARM") arm(Transport::Http);
  else if (value == "LEFT_START" || value == "RIGHT_START") {
    if (!startHold(value[0] == 'L' ? ActiveHold::Left : ActiveHold::Right, Transport::Http)) {
      respond(409, "{\"error\":\"hold rejected; outputs released\"}"); return;
    }
  }
  else if (value == "LEFT" || value == "RIGHT" || value == "LEFT2S" || value == "RIGHT2S" ||
           value == "LEFT20S" || value == "RIGHT20S") {
    if (!armValid(Transport::Http)) {
      disarm(); respond(409, "{\"error\":\"disarmed; ARM required\"}"); return;
    }
    const uint32_t duration = value.endsWith("20S") ? 20000 : (value.endsWith("2S") ? 2000 : 100);
    if (!press(value[0] == 'L' ? kLeftPin : kRightPin, duration, Transport::Http)) {
      respond(409, "{\"error\":\"press interrupted; outputs released\"}"); return;
    }
  } else {
    disarm(); respond(400, "{\"error\":\"unknown command\"}"); return;
  }
  respond(200, statusJson());
}
void beginArduinoOta() {
  ArduinoOTA.setHostname(kHostname);
  ArduinoOTA.setPassword(config.token);
  ArduinoOTA.setMdnsEnabled(false);
  ArduinoOTA.onStart([] {
    // ArduinoOTA invokes this before the first flash write.
    disarm();
    otaInProgress = true;
  });
  ArduinoOTA.onEnd([] { disarm(); });
  ArduinoOTA.onError([](ota_error_t) {
    disarm();
    otaInProgress = false;
  });
  ArduinoOTA.begin();
}
void setup() {
  allOff();
  pinMode(kLeftPin, OUTPUT_OPEN_DRAIN);
  pinMode(kRightPin, OUTPUT_OPEN_DRAIN);
  disarm();
  Serial.begin(115200);
  WiFi.onEvent([](WiFiEvent_t, WiFiEventInfo_t info) {
    lastDisconnectReason.store(info.wifi_sta_disconnected.reason, std::memory_order_relaxed);
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  const char* headers[] = {"Authorization"};
  server.collectHeaders(headers, 1);
  server.on("/status", HTTP_GET, [] { if (authorized()) respond(200, statusJson()); });
  server.on("/command", HTTP_POST, httpCommand);
  server.on("/wifi/preferred", HTTP_POST, httpPreferredNetwork);
  server.onNotFound([] { respond(404, "{\"error\":\"not found\"}"); });
  Preferences prefs;
  if (prefs.begin("cn5-wifi", true)) {
    if (prefs.getBytesLength("config") == sizeof(config)) {
      prefs.getBytes("config", &config, sizeof(config)); configured = validConfig(config);
    }
    if (prefs.getBytesLength("preferred") == sizeof(preferred)) {
      prefs.getBytes("preferred", &preferred, sizeof(preferred));
      hasPreferred = cn5::validNetwork(preferred.ssid, sizeof(preferred.ssid),
                                      preferred.password, sizeof(preferred.password)) &&
                     strlen(preferred.password) >= 8 && strcmp(preferred.ssid, config.ssid);
    }
    prefs.end();
  }
  if (configured) beginWifi();
}
void loop() {
  if (armed && static_cast<uint32_t>(millis() - armedAt) >= kArmTimeoutMs) disarm();
  if (activeHold != ActiveHold::None &&
      static_cast<uint32_t>(millis() - holdStartedAt) >= kMaxHoldMs) disarm();
  const bool serialConnected = static_cast<bool>(Serial);
  if (hadSerial && !serialConnected) {
    if (armedBy == Transport::Serial) disarm();
    memset(command, 0, sizeof(command)); commandLength = 0; commandOverflow = false;
  }
  hadSerial = serialConnected;
  for (size_t i = 0; serialConnected && i < 64 && Serial.available(); ++i) {
    const int incoming = Serial.read();
    if (incoming < 0) break;
    const char ch = static_cast<char>(incoming);
    if (ch == '\r' || ch == '\n') {
      if (commandOverflow) { disarm(); Serial.println("Command too long: DISARMED"); }
      else if (commandLength) { command[commandLength] = 0; serialCommand(command); }
      memset(command, 0, sizeof(command)); commandLength = 0; commandOverflow = false;
    } else if (!commandOverflow) {
      if (commandLength < sizeof(command) - 1) command[commandLength++] = ch;
      else { commandOverflow = true; disarm(); }
    }
  }
  const bool connected = configured && !beginPending && WiFi.status() == WL_CONNECTED;
  if (connected != wasConnected) {
    disarm();
    if (connected) {
      server.begin();
      if (MDNS.begin(kHostname)) MDNS.addService("http", "tcp", 80);
      beginArduinoOta();
      if (Serial) Serial.printf("WIFI: CONNECTED; IP=%s; both outputs RELEASED; DISARMED\n", WiFi.localIP().toString().c_str());
    } else { ArduinoOTA.end(); server.stop(); MDNS.end(); }
    wasConnected = connected;
  }
  if (connected) {
    ArduinoOTA.handle();
    if (!otaInProgress) server.handleClient();
  }
  maintainWifi();
  delay(1);
}
