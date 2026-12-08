/* ============================================================================
 * DHKM17A1CL SMART HOME — UNIVERSAL WIFI OTA & DYNAMIC FIREBASE ESP NODE
 * Hỗ trợ tự động cả ESP8266 (NodeMCU) và ESP32 DevKit
 *
 * CƠ CHẾ KHÔNG CẦN NẠP CODE THỦ CÔNG KHI THÊM ESP / PHÒNG MỚI:
 * 1. Nạp firmware nền này chỉ 1 lần duy nhất cho mạch ESP trắng.
 * 2. Khi tạo phòng mới trên Web (D:\DOAN2\web-modern), nhập IP WiFi của mạch
 *    và bấm "Lưu & Đồng bộ Firebase" (hoặc "Gửi cấu hình qua WiFi").
 * 3. Mạch nhận tên nhánh phòng (/config?room=Phong5), lưu vào EEPROM, rồi tự
 *    đọc danh sách chân GPIO & loại thiết bị từ /NhaThongMinh/PhongMoRong/<room>
 *    để điều khiển Relay / Servo / DHT22 / Gas / Báo cháy ở thời gian thực!
 * 4. Hỗ trợ nạp đè file .bin mới trực tiếp từ trình duyệt qua http://<IP>/update
 *    hoặc qua cổng mạng ArduinoOTA.
 * ============================================================================ */

#include <Arduino.h>
#if defined(ESP32)
  #include <WiFi.h>
  #include <WebServer.h>
  #include <Update.h>
  #include <ESP32Servo.h>
#else
  #include <ESP8266WiFi.h>
  #include <ESP8266WebServer.h>
  #include <ESP8266HTTPUpdateServer.h>
  #include <Servo.h>
#endif

#include <ArduinoOTA.h>
#include <EEPROM.h>
#include <DHTesp.h>
#include <Firebase_ESP_Client.h>
#include "addons/TokenHelper.h"
#include "addons/RTDBHelper.h"

// ================= 1. CẤU HÌNH WIFI & FIREBASE CHUNG =================
#define WIFI_SSID     "iPhone"
#define WIFI_PASSWORD "244466666"
#define API_KEY       "AIzaSyBVm44sWtW23fV3T0n3WpqQjgxZrSwxGpY"
#define DATABASE_URL  "https://doan2-13598-default-rtdb.firebaseio.com"

String roomKey = "Phong5";
bool relayActiveLow = true;

#if defined(ESP32)
  WebServer server(80);
#else
  ESP8266WebServer server(80);
  ESP8266HTTPUpdateServer httpUpdater;
#endif

FirebaseData fbdo;
FirebaseAuth auth;
FirebaseConfig config;

DHTesp dhtSensor;
int activeDhtPin = -1;
Servo dynServo;
int activeServoPin = -1;

unsigned long lastSyncMs = 0;
unsigned long lastSensorMs = 0;

// Lưu / đọc tên nhánh phòng từ EEPROM để không mất khi mất điện
void saveRoomToEeprom(const String& r) {
  EEPROM.begin(64);
  uint8_t len = min((unsigned int)r.length(), 30U);
  EEPROM.write(0, 0xA5);
  EEPROM.write(1, len);
  for (uint8_t i = 0; i < len; i++) EEPROM.write(2 + i, r[i]);
  EEPROM.commit();
}

void loadRoomFromEeprom() {
  EEPROM.begin(64);
  if (EEPROM.read(0) == 0xA5) {
    uint8_t len = EEPROM.read(1);
    if (len > 0 && len <= 30) {
      String s = "";
      for (uint8_t i = 0; i < len; i++) s += char(EEPROM.read(2 + i));
      roomKey = s;
    }
  }
}

int resolvePin(String s) {
  s.trim(); s.toUpperCase();
  if (s == "D0") return 16; if (s == "D1") return 5;  if (s == "D2") return 4;
  if (s == "D3") return 0;  if (s == "D4") return 2;  if (s == "D5") return 14;
  if (s == "D6") return 12; if (s == "D7") return 13; if (s == "D8") return 15;
  if (s == "A0") return A0;
  return s.toInt();
}

void driveRelay(int pin, bool turnOn) {
  if (relayActiveLow) {
    if (turnOn) { pinMode(pin, OUTPUT); digitalWrite(pin, LOW); }
    else        { pinMode(pin, INPUT); }
  } else {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, turnOn ? HIGH : LOW);
  }
}

void sendCorsHeaders() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
}

void syncDynamicRoom(bool readSensorsNow) {
  String base = "/NhaThongMinh/PhongMoRong/" + roomKey;
  Firebase.RTDB.setString(&fbdo, base + "/thong_tin/esp_ip", WiFi.localIP().toString());

  if (Firebase.RTDB.getBool(&fbdo, base + "/thong_tin/relay_active_low")) {
    relayActiveLow = fbdo.to<bool>();
  }

  if (!Firebase.RTDB.getJSON(&fbdo, base + "/chuc_nang")) return;
  FirebaseJson rootJson = fbdo.to<FirebaseJson>();
  size_t count = rootJson.iteratorBegin();

  // Duyệt các nhánh con cấp 1 (fn_1, fn_2, ...)
  for (size_t i = 0; i < count; i++) {
    int type = 0; String fnId, rawVal;
    rootJson.iteratorGet(i, type, fnId, rawVal);
    if (!rawVal.startsWith("{")) continue;

    FirebaseJson fn;
    fn.setJsonData(rawVal);
    FirebaseJsonData dLoai, dGpio, dState;
    fn.get(dLoai, "loai");
    fn.get(dGpio, "gpio");
    if (!dLoai.success || !dGpio.success) continue;

    String loai = dLoai.to<String>();
    int pin = resolvePin(dGpio.to<String>());

    if (loai == "light" || loai == "fan" || loai == "plug") {
      fn.get(dState, "trang_thai");
      driveRelay(pin, dState.success ? dState.to<bool>() : false);
    } else if (loai == "servo") {
      fn.get(dState, "trang_thai");
      if (activeServoPin != pin) { dynServo.attach(pin); activeServoPin = pin; }
      dynServo.write((dState.success && dState.to<bool>()) ? 90 : 0);
    } else if (readSensorsNow && loai == "dht") {
      if (activeDhtPin != pin) { dhtSensor.setup(pin, DHTesp::DHT22); activeDhtPin = pin; }
      TempAndHumidity th = dhtSensor.getTempAndHumidity();
      if (!isnan(th.temperature) && !isnan(th.humidity)) {
        FirebaseJson upd;
        upd.set("nhiet_do", round(th.temperature * 10.0) / 10.0);
        upd.set("do_am", round(th.humidity * 10.0) / 10.0);
        Firebase.RTDB.updateNode(&fbdo, base + "/chuc_nang/" + fnId, &upd);
      }
    } else if (readSensorsNow && (loai == "gas" || loai == "fire")) {
      int adc = analogRead(pin);
      #if !defined(ESP32)
        adc = map(adc, 0, 1023, 0, 4095); // Quy đổi thống nhất thang 0..4095 với ESP32
      #endif
      int pct = constrain(map(adc, 0, 4095, 0, 100), 0, 100);
      FirebaseJson upd;
      if (loai == "gas") {
        upd.set("gas_adc", adc);
        upd.set("gas_pct", pct);
        upd.set("ro_ri_gas", adc > 1200);
      } else {
        bool fire = adc < 1500; // Flame AO kéo thấp khi có lửa
        upd.set("lua_pct", fire ? (100 - pct) : 0);
        upd.set("co_chay", fire);
      }
      Firebase.RTDB.updateNode(&fbdo, base + "/chuc_nang/" + fnId, &upd);
    }
  }
  rootJson.iteratorEnd();
}

void setup() {
  Serial.begin(115200);
  loadRoomFromEeprom();

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting WiFi");
  while (WiFi.status() != WL_CONNECTED) { delay(300); Serial.print("."); }
  Serial.println("\nIP: " + WiFi.localIP().toString() + " | Room: " + roomKey);

  // 1. Cổng nạp Firmware không dây từ Web (POST http://<IP>/update)
  #if defined(ESP32)
    server.on("/update", HTTP_OPTIONS, []() { sendCorsHeaders(); server.send(204); });
    server.on("/update", HTTP_POST, []() {
      sendCorsHeaders();
      server.send(200, "text/plain", Update.hasError() ? "FAIL" : "OK");
      delay(400);
      ESP.restart();
    }, []() {
      HTTPUpload& upload = server.upload();
      if (upload.status == UPLOAD_FILE_START) Update.begin(UPDATE_SIZE_UNKNOWN);
      else if (upload.status == UPLOAD_FILE_WRITE) Update.write(upload.buf, upload.currentSize);
      else if (upload.status == UPLOAD_FILE_END) Update.end(true);
    });
  #else
    httpUpdater.setup(&server, "/update");
  #endif

  // 2. Cổng kiểm tra trạng thái & nhận tên phòng từ Web qua WiFi
  server.on("/status", HTTP_GET, []() {
    sendCorsHeaders();
    String body = "{\"ok\":true,\"room\":\"" + roomKey + "\",\"ip\":\"" + WiFi.localIP().toString() + "\"}";
    server.send(200, "application/json", body);
  });

  server.on("/config", HTTP_OPTIONS, []() { sendCorsHeaders(); server.send(204); });
  server.on("/config", HTTP_POST, []() {
    sendCorsHeaders();
    if (server.hasArg("room") && server.arg("room").length() > 0) {
      roomKey = server.arg("room");
      saveRoomToEeprom(roomKey);
    }
    server.send(200, "application/json", "{\"ok\":true,\"room\":\"" + roomKey + "\"}");
  });

  server.begin();

  // 3. Cho phép nạp OTA từ PlatformIO / Arduino IDE qua mạng WiFi
  ArduinoOTA.setHostname(("esp-" + roomKey).c_str());
  ArduinoOTA.begin();

  // 4. Kết nối Firebase RTDB
  config.api_key = API_KEY;
  config.database_url = DATABASE_URL;
  config.token_status_callback = tokenStatusCallback;
  Firebase.begin(&config, &auth);
  Firebase.reconnectWiFi(true);
  Firebase.signUp(&config, &auth, "", "");
}

void loop() {
  server.handleClient();
  ArduinoOTA.handle();

  if (Firebase.ready() && millis() - lastSyncMs >= 1000) {
    lastSyncMs = millis();
    bool readSensors = (millis() - lastSensorMs >= 4000);
    if (readSensors) lastSensorMs = millis();
    syncDynamicRoom(readSensors);
  }
}
