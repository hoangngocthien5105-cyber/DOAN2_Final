#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <Servo.h>
#include <Firebase_ESP_Client.h>

#include "addons/TokenHelper.h"
#include "addons/RTDBHelper.h"

// ================= 1. CẤU HÌNH WIFI & FIREBASE (KHỚP ESP32 & AI_SERVER) =================
struct WifiConfig {
    const char *ssid;
    const char *password;
};

const WifiConfig WIFI_LIST[] = {
    {"iPhone", "244466666"},
    {"Hoi",    "07081583"},
};
constexpr size_t WIFI_COUNT = sizeof(WIFI_LIST) / sizeof(WIFI_LIST[0]);

#define API_KEY "AIzaSyBVm44sWtW23fV3T0n3WpqQjgxZrSwxGpY"
#define DATABASE_URL "https://doan2-13598-default-rtdb.firebaseio.com"

// ================= 2. ĐỊNH NGHĨA CHÂN RELAY & SERVO =================
#define RELAY_DEN1_PIN  D1  // GPIO 5  -> IN1 (Đèn 1 - Phòng 1)
#define RELAY_DEN2_PIN  D2  // GPIO 4  -> IN2 (Đèn 2 - Phòng 2)
#define RELAY_QUAT_PIN  D7  // GPIO 13 -> IN3 (Quạt 5V - Phòng 3)
#define RELAY_AUX_PIN   D4  // GPIO 2  -> IN4 (Dự phòng - rút dây nếu không dùng để tránh kẹt Boot)

#define SERVO_CUA_PIN   D5  // GPIO 14 -> Servo 1 (Đóng/Mở cửa)
#define SERVO_2_PIN     D6  // GPIO 12 -> Servo 2 (Giàn phơi / Cửa phụ)

// true  = Relay 5V kích mức LOW (phổ thông, dùng chế độ thả nổi INPUT để tắt tuyệt đối)
// false = Relay kích mức HIGH (nếu thấy bật/tắt bị ngược, đổi dòng dưới thành false)
#define RELAY_ACTIVE_LOW  true

// Đổi thành false nếu không dùng kênh IN4 để tránh đụng chân Boot D4 (GPIO 2)
#define USE_RELAY_AUX     true

// Góc quay Servo
#define CUA_DONG_ANGLE    0
#define CUA_MO_ANGLE      90
#define SERVO2_OFF_ANGLE  0
#define SERVO2_ON_ANGLE   90

// ================= 3. BIẾN HỆ THỐNG =================
FirebaseData fbdoStream;
FirebaseAuth auth;
FirebaseConfig config;
bool signupOK = false;
bool streamStarted = false;
bool callbackRegistered = false;
volatile bool stateDirty = false;

Servo servoCua;
Servo servo2;

// Trạng thái thiết bị
bool den1State = false;
bool den2State = false;
bool quatState = false;
bool auxState  = false;
bool cuaOpen   = false;

bool autoMode = true;
bool manualServo2Cmd = false;
bool isRaining = false;

int currentCuaAngle = -1;
int currentServo2Angle = -1;

// Tự ngắt xung Servo sau khi quay xong (chống nóng, chống rung, không nhiễu Wi-Fi/SSL)
bool servoCuaAttached = false;
unsigned long servoCuaMoveTime = 0;
bool servo2Attached = false;
unsigned long servo2MoveTime = 0;

unsigned long lastStatusPrint = 0;
unsigned long lastFbRetry = 0;
unsigned long lastStreamErrPrint = 0;

// ================= 4. ĐIỀU KHIỂN RELAY & SERVO =================
void setRelayState(uint8_t pin, bool turnOn) {
#if RELAY_ACTIVE_LOW
    if (turnOn) {
        pinMode(pin, OUTPUT);
        digitalWrite(pin, LOW);   // Kéo xuống GND (0V) -> BẬT Relay chắc chắn
    } else {
        pinMode(pin, INPUT);      // Thả nổi (High-Z) -> ngắt hoàn toàn dòng rò 5V->3.3V để TẮT hẳn
    }
#else
    pinMode(pin, OUTPUT);
    digitalWrite(pin, turnOn ? HIGH : LOW);
#endif
}

void applyRelays() {
    setRelayState(RELAY_DEN1_PIN, den1State);
    setRelayState(RELAY_DEN2_PIN, den2State);
    setRelayState(RELAY_QUAT_PIN, quatState);
#if USE_RELAY_AUX
    setRelayState(RELAY_AUX_PIN, auxState);
#endif
}

void moveServoCua(int angle) {
    if (angle == currentCuaAngle) return;
    currentCuaAngle = angle;
    if (!servoCuaAttached) {
        servoCua.attach(SERVO_CUA_PIN, 500, 2400);
        servoCuaAttached = true;
    }
    servoCua.write(angle);
    servoCuaMoveTime = millis();
    Serial.printf("[SERVO 1 - CUA] Quay %d do (%s)\n", angle, cuaOpen ? "MO CUA" : "DONG CUA");
}

void moveServo2(int angle) {
    if (angle == currentServo2Angle) return;
    currentServo2Angle = angle;
    if (!servo2Attached) {
        servo2.attach(SERVO_2_PIN, 500, 2400);
        servo2Attached = true;
    }
    servo2.write(angle);
    servo2MoveTime = millis();
    Serial.printf("[SERVO 2] Quay %d do (%s)\n",
                  angle, (angle == SERVO2_ON_ANGLE) ? "THU DO" : "PHOI DO");
}

void applyServos() {
    moveServoCua(cuaOpen ? CUA_MO_ANGLE : CUA_DONG_ANGLE);

    int targetS2 = autoMode ? (isRaining ? SERVO2_ON_ANGLE : SERVO2_OFF_ANGLE)
                            : (manualServo2Cmd ? SERVO2_ON_ANGLE : SERVO2_OFF_ANGLE);
    moveServo2(targetS2);
}

void checkServoDetach() {
    unsigned long now = millis();
    if (servoCuaAttached && (now - servoCuaMoveTime > 850)) {
        servoCua.detach();
        servoCuaAttached = false;
    }
    if (servo2Attached && (now - servo2MoveTime > 850)) {
        servo2.detach();
        servo2Attached = false;
    }
}

// ================= 5. HỖ TRỢ ĐỌC BOOLEAN LINH HOẠT (true/false, 1/0, "true"/"false") =================
bool parseBoolString(String s, bool fallback) {
    s.trim();
    s.replace("\"", "");
    s.trim();
    s.toLowerCase();
    if (s == "true" || s == "1" || s == "on") return true;
    if (s == "false" || s == "0" || s == "off") return false;
    return fallback;
}

template <typename StreamT>
bool parseBoolFromStream(StreamT &fb, bool fallback) {
    switch (fb.dataTypeEnum()) {
        case fb_esp_rtdb_data_type_boolean:
            return fb.boolData();
        case fb_esp_rtdb_data_type_integer:
            return fb.intData() != 0;
        case fb_esp_rtdb_data_type_string:
            return parseBoolString(fb.stringData(), fallback);
        default:
            return fallback;
    }
}

bool parseBoolFromJson(FirebaseJsonData &res, bool fallback) {
    if (!res.success) return fallback;
    if (res.typeNum == FirebaseJson::JSON_BOOL)   return res.to<bool>();
    if (res.typeNum == FirebaseJson::JSON_INT)    return res.to<int>() != 0;
    if (res.typeNum == FirebaseJson::JSON_STRING) return parseBoolString(res.to<String>(), fallback);
    return fallback;
}

struct FieldMap {
    const char *path;
    bool *state;
};

const FieldMap FIELDS[] = {
    {"Phong1/trang_thai_den_1",        &den1State},
    {"Phong2/trang_thai_den_2",        &den2State},
    {"Phong3/trang_thai_quat",         &quatState},
    {"NgoaiTroi/co_mua",               &isRaining},
    {"DieuKhien/trang_thai_relay_4",   &auxState},
    {"DieuKhien/trang_thai_cua",       &cuaOpen},
    {"DieuKhien/che_do_tu_dong",       &autoMode},
    {"DieuKhien/thu_quan_ao_thu_cong", &manualServo2Cmd},
};

bool *findField(const String &rawPath) {
    const char *p = rawPath.c_str();
    if (p[0] == '/') p++;
    for (const auto &f : FIELDS) {
        if (strcmp(p, f.path) == 0) return f.state;
    }
    return nullptr;
}

// ================= 6. XỬ LÝ DỮ LIỆU STREAM TỪ /NhaThongMinh =================
template <typename StreamT>
void handleStreamData(StreamT &fb) {
    String path = fb.dataPath();
    bool prevDen1 = den1State, prevDen2 = den2State, prevQuat = quatState;
    bool prevAux = auxState, prevCua = cuaOpen, prevAuto = autoMode;
    bool prevManualS2 = manualServo2Cmd, prevRain = isRaining;
    bool isFullSync = (path == "/" && fb.eventType() == "put");

    Serial.printf("[STREAM] %s %s (%s)\n",
                  fb.eventType().c_str(), path.c_str(), fb.dataType().c_str());

    if (fb.dataTypeEnum() == fb_esp_rtdb_data_type_json) {
        FirebaseJson *json = fb.jsonObjectPtr();
        FirebaseJsonData res;

        if (path == "/") {
            for (const auto &f : FIELDS) {
                if (json->get(res, f.path)) {
                    *f.state = parseBoolFromJson(res, *f.state);
                }
            }
            // Hỗ trợ patch "/" có key phẳng chứa '/' khi web update() nhiều path cùng lúc
            size_t len = json->iteratorBegin();
            int type = 0;
            String key, val;
            for (size_t i = 0; i < len; i++) {
                json->iteratorGet(i, type, key, val);
                if (key.indexOf('/') >= 0) {
                    if (bool *target = findField(key)) {
                        *target = parseBoolString(val, *target);
                    }
                }
            }
            json->iteratorEnd();
        } else {
            String prefix = path.substring(1) + "/";
            for (const auto &f : FIELDS) {
                if (strncmp(f.path, prefix.c_str(), prefix.length()) == 0) {
                    if (json->get(res, f.path + prefix.length())) {
                        *f.state = parseBoolFromJson(res, *f.state);
                    }
                }
            }
        }
    } else if (bool *target = findField(path)) {
        *target = parseBoolFromStream(fb, *target);
    }

    bool changed = isFullSync ||
                   (den1State != prevDen1) || (den2State != prevDen2) || (quatState != prevQuat) ||
                   (auxState != prevAux)   || (cuaOpen != prevCua)    || (autoMode != prevAuto) ||
                   (manualServo2Cmd != prevManualS2) || (isRaining != prevRain);

    if (changed) {
        stateDirty = true;
    }
}

void streamCallback(FirebaseStream data) {
    handleStreamData(data);
}

void streamTimeoutCallback(bool timeout) {
    if (timeout) {
        Serial.println("[STREAM] Timeout, dang tu ket noi lai...");
    }
    if (!fbdoStream.httpConnected() && (millis() - lastStreamErrPrint >= 3000)) {
        lastStreamErrPrint = millis();
        Serial.printf("[STREAM LOI] %s\n", fbdoStream.errorReason().c_str());
    }
}

void initFirebaseIfNeeded() {
    if (WiFi.status() != WL_CONNECTED) return;

    // Đảm bảo cả 2 Servo đã nhả xung trước khi chạy BearSSL
    if (servoCuaAttached) { servoCua.detach(); servoCuaAttached = false; }
    if (servo2Attached)   { servo2.detach();   servo2Attached = false;   }

    if (!signupOK) {
        Serial.println("[FIREBASE] Dang dang nhap Firebase...");
        Serial.flush();
        if (Firebase.signUp(&config, &auth, "", "")) {
            Serial.println("[FIREBASE] Dang nhap thanh cong!");
            signupOK = true;
            config.token_status_callback = tokenStatusCallback;
            Firebase.begin(&config, &auth);
            Firebase.reconnectWiFi(false); // Tự quản lý quét nhiều Wi-Fi trong loop()
        } else {
            Serial.printf("[FIREBASE] Loi SignUp: %s\n", config.signer.signupError.message.c_str());
            return;
        }
    }

    if (signupOK && !streamStarted && Firebase.ready()) {
        if (!Firebase.RTDB.beginStream(&fbdoStream, "/NhaThongMinh")) {
            Serial.printf("[FIREBASE] Loi beginStream: %s\n", fbdoStream.errorReason().c_str());
            return;
        }
        if (fbdoStream.streamAvailable()) {
            handleStreamData(fbdoStream);
        }
        if (!callbackRegistered) {
            Firebase.RTDB.setStreamCallback(&fbdoStream, streamCallback, streamTimeoutCallback);
            callbackRegistered = true;
        }
        streamStarted = true;
        Serial.println("[FIREBASE] Da bat Stream /NhaThongMinh thanh cong! San sang nhan lenh.");
    }
}

bool scanAndConnectWiFi() {
    WiFi.scanDelete();
    WiFi.disconnect();
    delay(100);

    Serial.println("[WIFI] Dang quet mang Wi-Fi...");
    int n = WiFi.scanNetworks();
    if (n <= 0) {
        Serial.printf("[WIFI] Khong quet duoc mang nao (ket qua=%d).\n", n);
        WiFi.scanDelete();
        return false;
    }

    int32_t bestRssi[WIFI_COUNT];
    for (size_t k = 0; k < WIFI_COUNT; k++) bestRssi[k] = INT32_MIN;

    Serial.printf("[WIFI] Tim thay %d mang:\n", n);
    for (int i = 0; i < n; i++) {
        String ssid = WiFi.SSID(i);
        int32_t rssi = WiFi.RSSI(i);
        bool matched = false;
        for (size_t k = 0; k < WIFI_COUNT; k++) {
            if (ssid == WIFI_LIST[k].ssid) {
                matched = true;
                if (rssi > bestRssi[k]) bestRssi[k] = rssi;
            }
        }
        Serial.printf("  %s %2d: %-24s (%d dBm)\n",
                      matched ? "->" : "  ", i + 1, ssid.c_str(), rssi);
    }
    WiFi.scanDelete();

    bool tried[WIFI_COUNT] = {};
    for (size_t step = 0; step < WIFI_COUNT; step++) {
        int bestIdx = -1;
        for (size_t k = 0; k < WIFI_COUNT; k++) {
            if (!tried[k] && bestRssi[k] != INT32_MIN &&
                (bestIdx < 0 || bestRssi[k] > bestRssi[bestIdx])) {
                bestIdx = (int)k;
            }
        }
        if (bestIdx < 0) break;
        tried[bestIdx] = true;

        Serial.printf("[WIFI] Dang ket noi '%s'", WIFI_LIST[bestIdx].ssid);
        WiFi.begin(WIFI_LIST[bestIdx].ssid, WIFI_LIST[bestIdx].password);

        unsigned long t0 = millis();
        while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000) {
            checkServoDetach();
            delay(500);
            Serial.print(".");
        }
        Serial.println();

        if (WiFi.status() == WL_CONNECTED) {
            Serial.printf("[WIFI] Da ket noi '%s'! IP: %s | RSSI: %d dBm\n",
                          WiFi.SSID().c_str(), WiFi.localIP().toString().c_str(), WiFi.RSSI());
            return true;
        }

        Serial.printf("[WIFI] Chua vao duoc '%s' (status=%d).\n",
                      WIFI_LIST[bestIdx].ssid, (int)WiFi.status());
        WiFi.disconnect();
        delay(300);
    }

    Serial.println("[WIFI] Khong tim thay hoac khong vao duoc mang da cau hinh.");
    return false;
}

void connectWiFi() {
    WiFi.persistent(false);
    WiFi.mode(WIFI_STA);
    WiFi.setSleepMode(WIFI_NONE_SLEEP);
    WiFi.setAutoReconnect(true);

    for (int attempt = 1; attempt <= 3 && WiFi.status() != WL_CONNECTED; attempt++) {
        Serial.printf("[WIFI] Lan quet & ket noi %d/3:\n", attempt);
        if (scanAndConnectWiFi()) return;
        if (attempt < 3) delay(1000);
    }

    Serial.println("[WIFI] Chua ket noi duoc luc khoi dong - se tu quet lai trong loop().");
}

// ================= 7. SETUP & LOOP =================
void setup() {
    Serial.begin(115200);
    delay(400);
    Serial.println("\n\n========================================");
    Serial.println("   ESP8266 DIEU KHIEN NHA THONG MINH    ");
    Serial.println("========================================");

    // 1. Tắt toàn bộ Relay bằng chế độ cắt dòng rò ngay khi bật nguồn
    applyRelays();
    Serial.println("[1/3] Da khoi tao Relay (TAT mac dinh).");

    // 2. Đưa từng Servo về 0 độ rồi DETACH hoàn toàn TRƯỚC KHI bật Wi-Fi/SSL (tránh sụt áp treo mạch)
    moveServoCua(CUA_DONG_ANGLE);
    delay(450);
    servoCua.detach();
    servoCuaAttached = false;

    delay(150);

    moveServo2(SERVO2_OFF_ANGLE);
    delay(450);
    servo2.detach();
    servo2Attached = false;
    Serial.println("[2/3] Da dua 2 Servo ve 0 do va ngat xung.");
    Serial.flush();

    // 3. Cấu hình BearSSL tối ưu cho RAM ESP8266 và kết nối Wi-Fi
    fbdoStream.setBSSLBufferSize(2048, 1024);
    fbdoStream.setResponseSize(2048);

    config.api_key = API_KEY;
    config.database_url = DATABASE_URL;
    config.timeout.serverResponse = 10 * 1000;
    config.timeout.rtdbStreamReconnect = 1 * 1000;
    config.timeout.rtdbStreamError = 3 * 1000;

    Serial.println("[3/3] Dang ket noi Wi-Fi...");
    Serial.flush();
    connectWiFi();

    initFirebaseIfNeeded();
}

void loop() {
    checkServoDetach();

    unsigned long now = millis();

    // Tự quét và kết nối lại Wi-Fi nếu bị rớt
    static unsigned long lastWifiRetry = 0;
    if (WiFi.status() != WL_CONNECTED) {
        if (streamStarted && !fbdoStream.isPause()) {
            fbdoStream.pauseFirebase(true);
        }
        if (now - lastWifiRetry >= 10000) {
            Serial.printf("[WIFI] Mat ket noi (status=%d), dang quet lai...\n",
                          (int)WiFi.status());
            scanAndConnectWiFi();
            lastWifiRetry = millis();
        }
        delay(50);
        return;
    }

    if (streamStarted && fbdoStream.isPause()) {
        fbdoStream.pauseFirebase(false);
        if (!Firebase.RTDB.beginStream(&fbdoStream, "/NhaThongMinh")) {
            Serial.printf("[FIREBASE] Loi noi lai Stream: %s\n", fbdoStream.errorReason().c_str());
        }
    }

    // Thử đăng nhập / mở Stream nếu chưa hoàn tất
    if ((!signupOK || !streamStarted) && (now - lastFbRetry >= 3000)) {
        lastFbRetry = now;
        initFirebaseIfNeeded();
    }

    if (signupOK) {
        Firebase.ready();
    }

    // Áp dụng lệnh ra Relay & Servo ngoài callback (tránh nặng stack trong callback ESP8266)
    if (stateDirty) {
        stateDirty = false;
        applyRelays();
        applyServos();
        Serial.printf("[SYNC] Den1(P1):%d | Den2(P2):%d | Quat(P3):%d | R4:%d | Cua:%s | Auto:%d | Mua:%d\n",
                      den1State, den2State, quatState, auxState,
                      cuaOpen ? "MO" : "DONG", autoMode, isRaining);
    }

    // In trạng thái mỗi 10 giây
    if (now - lastStatusPrint >= 10000) {
        lastStatusPrint = now;
        Serial.printf("[SYS] Heap:%u | WiFi:%s (%d dBm) | Stream:%s | Den1:%d Den2:%d Quat:%d Cua:%s\n",
                      (unsigned)ESP.getFreeHeap(), WiFi.SSID().c_str(), WiFi.RSSI(),
                      (streamStarted && fbdoStream.httpConnected()) ? "OK" : "WAIT",
                      den1State, den2State, quatState, cuaOpen ? "MO" : "DONG");
    }

    delay(10);
}