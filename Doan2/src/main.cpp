#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <Wire.h>
#include <U8g2lib.h>
#include <DHTesp.h>
#include <Firebase_ESP_Client.h>
#include <driver/i2s.h>
#include <freertos/ringbuf.h>
#include <math.h>
#include <esp_system.h>

#include "addons/TokenHelper.h"
#include "addons/RTDBHelper.h"
#include "SmartKey.h"

// ================= 1. CẤU HÌNH WIFI & FIREBASE =================
#define WIFI_SSID "iPhone"
#define WIFI_PASSWORD "244466666"
#define WIFI_FALLBACK_SSID "Hoi"
#define WIFI_FALLBACK_PASSWORD "07081583"
#define API_KEY "AIzaSyBVm44sWtW23fV3T0n3WpqQjgxZrSwxGpY"
#define DATABASE_URL "https://doan2-13598-default-rtdb.firebaseio.com"

// ================= 1B. THÔNG SỐ TỐI ƯU & NGƯỠNG TỰ BẬT QUẠT =================
#define CPU_FREQ_MHZ         160                 // 160 MHz: mát chip, Wi-Fi/SSL và I2S chạy mượt
#define WIFI_TX_POWER        WIFI_POWER_17dBm    // Giữ sóng khỏe với iPhone mà vẫn mát
#define SENSOR_PERIOD_MS     50                  // Đọc lửa/gas/mưa mỗi 50 ms
#define DHT_STEP_MS          1200                // Đọc luân phiên từng DHT22 mỗi 1.2 s
#define FIREBASE_PERIOD_MS   10000               // Đẩy dữ liệu định kỳ 10 s
#define FIREBASE_MIN_GAP_MS  2000                // Khi có biến động đẩy ngay nhưng cách nhau >= 2 s
#define MIC_GAIN_SHIFT       14                  // Chuẩn 14 (dịch 14 bit từ 32-bit xuống 16-bit): Độ méo = 0.0%
#define STATUS_PRINT_MS      10000               // In tình trạng hệ thống mỗi 10 s

#define TEMP_FAN_ON_C        40.0f               // Nhiệt độ vượt 40°C -> lập tức bật quạt Phòng 3
#define TEMP_FAN_OFF_C       38.0f               // Hạ dưới 38°C và hết gas -> tự tắt quạt (chống bật/tắt liên tục)
#define AUTO_FAN_OFF_SAFE    true                // Đổi thành false nếu chỉ muốn tự bật, còn tắt bằng tay/Firebase

// ================= 2A. ĐỊNH NGHĨA CHÂN CẢM BIẾN (ĐÃ BỎ SERVO) =================
#define DHT1_PIN 4

#define DHT2_PIN 16
#define FLAME_DO_PIN 26
#define FLAME_AO_PIN 35

#define DHT3_PIN 17
#define GAS_DO_PIN 25
#define GAS_AO_PIN 32

#define RAIN_DO_PIN 27
#define RAIN_AO_PIN 34

#define OLED_SDA 21
#define OLED_SCL 22

// ================= 2B. ĐỊNH NGHĨA CHÂN MICRO INMP441 & LOA MAX98357A =================
#define I2S_SPK_PORT I2S_NUM_0
#define SPK_BCLK_PIN 15
#define SPK_LRC_PIN  2
#define SPK_DIN_PIN  23

#define I2S_MIC_PORT I2S_NUM_1
#define MIC_SCK_PIN  18
#define MIC_WS_PIN   19
#define MIC_SD_PIN   5

const int UDP_MIC_PORT = 4444;
const int UDP_SPK_PORT = 4445;

// ================= 3. KHỞI TẠO ĐỐI TƯỢNG =================
U8G2_SSD1306_128X64_NONAME_F_HW_I2C u8g2(U8G2_R0, /* reset=*/ U8X8_PIN_NONE, /* clock=*/ OLED_SCL, /* data=*/ OLED_SDA);

DHTesp dht1;
DHTesp dht2;
DHTesp dht3;

// Mỗi task dùng một đối tượng WiFiUDP riêng biệt để tránh xung đột bộ nhớ
WiFiUDP udpAudio;     // Nhận âm thanh (task udpRx)
WiFiUDP udpMicTx;     // Gửi tiếng mic (task mic)
WiFiUDP udpCtrlTx;    // Gửi lệnh điều khiển CMD:BOOT

RingbufHandle_t spkRingBuf = NULL;

FirebaseData fbdo;
FirebaseAuth auth;
FirebaseConfig config;
volatile bool signupOK = false;

float t1 = 0, h1 = 0;
float t2 = 0, h2 = 0;
float t3 = 0, h3 = 0;

volatile bool isFire = false;
int flameAO = 4095;

volatile bool isGasLeak = false;
int gasAO = 0;

volatile bool isRaining = false;
int rainAO = 4095;

// Biến tự động bật quạt Phòng 3 khi quá nhiệt (>40°C) hoặc rò rỉ khí gas
volatile bool isOverTemp = false;
volatile bool autoFanActive = false;
volatile bool fanCmdPending = false;
volatile bool fanCmdValue = false;
volatile bool doorCmdPending = false;
volatile bool doorCmdValue = false;
volatile bool smartKeySyncPending = false;
bool prevSmartKeyAuth = false;

volatile bool isListeningMic = true;
volatile bool uploadRequested = false;

String aiLastReply = "San sang lang nghe!";

IPAddress laptopIP;
volatile uint32_t laptopIPRaw = 0;
volatile bool hasLaptopIP = false;
bool hasGreetedLaptop = false;
volatile unsigned long lastLaptopAliveTime = 0;
volatile unsigned long lastSpkReceiveTime = 0;
volatile uint32_t spkDropCount = 0;
volatile uint32_t micTxCount = 0;

bool prevFire = false;
bool prevGas = false;
bool prevRain = false;
bool prevOverTemp = false;

unsigned long lastSensorTime = 0;
unsigned long lastDHTReadTime = 0;
unsigned long lastAlarmBeepTime = 0;
unsigned long lastStatusPrint = 0;

// Quản lý hiển thị Khuôn mặt AI & Tự động trở về sau khi xem dữ liệu
int oledPage = 4;                                 // 4 = Khuôn mặt AI (Mặc định)
unsigned long dataPageShownTime = 0;
const unsigned long DATA_DISPLAY_DURATION = 7000; // Hiện bảng dữ liệu 7 giây rồi quay lại mặt AI

// Biến hiệu ứng nhấp nháy mắt Robot AI
unsigned long lastEyeBlinkTime = 0;
unsigned long nextBlinkInterval = 2600;
unsigned long lastFaceAnimTime = 0;
bool isEyeBlinking = false;
int eyeLookOffsetX = 0;

#define UI_TEXT_MAX 96
portMUX_TYPE uiMux = portMUX_INITIALIZER_UNLOCKED;
volatile int  pendingPage = -1;
volatile bool pendingText = false;
volatile bool pendingRender = false;
char pendingTextBuf[UI_TEXT_MAX];

void requestPage(int p) {
    if (p < 0 || p > 3) p = 4;
    portENTER_CRITICAL(&uiMux);
    pendingPage = p;
    portEXIT_CRITICAL(&uiMux);
}

void requestText(const char *s) {
    portENTER_CRITICAL(&uiMux);
    strncpy(pendingTextBuf, s, UI_TEXT_MAX - 1);
    pendingTextBuf[UI_TEXT_MAX - 1] = '\0';
    pendingText = true;
    portEXIT_CRITICAL(&uiMux);
}

void requestRender() {
    pendingRender = true;
}

void renderOLED();

// ================= 4. TIẾN TRÌNH PHÁT LOA ĐỘC LẬP TỪ BỘ ĐỆM RAM =================
void speakerPlayTask(void *pvParameters) {
    size_t itemSize = 0;
    size_t bytesWritten = 0;
    bool wasPlaying = false;

    for (;;) {
        uint8_t *item = (uint8_t *)xRingbufferReceiveUpTo(spkRingBuf, &itemSize, pdMS_TO_TICKS(50), 1024);
        if (item != NULL) {
            if (itemSize > 0) {
                i2s_write(I2S_SPK_PORT, item, itemSize, &bytesWritten, portMAX_DELAY);
                lastSpkReceiveTime = millis();
                wasPlaying = true;
            }
            vRingbufferReturnItem(spkRingBuf, (void *)item);
        } else {
            if (wasPlaying) {
                i2s_zero_dma_buffer(I2S_SPK_PORT);
                wasPlaying = false;
            }
        }
    }
}

void setupSpeakerI2S() {
    i2s_config_t spk_config = {
        .mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX),
        .sample_rate = 16000,
        .bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT,
        .channel_format = I2S_CHANNEL_FMT_ONLY_LEFT,
        .communication_format = I2S_COMM_FORMAT_STAND_I2S,
        .intr_alloc_flags = ESP_INTR_FLAG_LEVEL1,
        .dma_buf_count = 6,
        .dma_buf_len = 256,
        .use_apll = true,
        .tx_desc_auto_clear = true
    };
    i2s_pin_config_t spk_pins = {
        .bck_io_num = SPK_BCLK_PIN,
        .ws_io_num = SPK_LRC_PIN,
        .data_out_num = SPK_DIN_PIN,
        .data_in_num = I2S_PIN_NO_CHANGE
    };
    i2s_driver_install(I2S_SPK_PORT, &spk_config, 0, NULL);
    i2s_set_pin(I2S_SPK_PORT, &spk_pins);
    i2s_zero_dma_buffer(I2S_SPK_PORT);

    spkRingBuf = xRingbufferCreate(12288, RINGBUF_TYPE_BYTEBUF);
    xTaskCreatePinnedToCore(speakerPlayTask, "SpkTask", 3072, NULL, 5, NULL, 1);
}

void setupMicI2S() {
    i2s_config_t mic_config = {
        .mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX),
        .sample_rate = 16000,
        .bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT,
        .channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT,
        .communication_format = I2S_COMM_FORMAT_STAND_I2S,
        .intr_alloc_flags = ESP_INTR_FLAG_LEVEL1,
        .dma_buf_count = 4,
        .dma_buf_len = 256,
        .use_apll = false
    };
    i2s_pin_config_t mic_pins = {
        .bck_io_num = MIC_SCK_PIN,
        .ws_io_num = MIC_WS_PIN,
        .data_out_num = I2S_PIN_NO_CHANGE,
        .data_in_num = MIC_SD_PIN
    };
    esp_err_t micErr = i2s_driver_install(I2S_MIC_PORT, &mic_config, 0, NULL);
    if (micErr != ESP_OK) {
        Serial.printf("[MIC LOI] i2s_driver_install that bai: %d\n", (int)micErr);
    }
    i2s_set_pin(I2S_MIC_PORT, &mic_pins);
}

void playToneSpk(int freqHz, int durationMs) {
    if (spkRingBuf == NULL) return;
    const int sampleRate = 16000;
    int totalSamples = (sampleRate * durationMs) / 1000;
    int16_t buf[256];

    for (int i = 0; i < totalSamples; i += 256) {
        int chunk = min(256, totalSamples - i);
        for (int j = 0; j < chunk; j++) {
            float angle = 2.0f * PI * freqHz * (i + j) / sampleRate;
            buf[j] = (int16_t)(sin(angle) * 8000);
        }
        xRingbufferSend(spkRingBuf, buf, chunk * sizeof(int16_t), pdMS_TO_TICKS(20));
    }
    lastSpkReceiveTime = millis();
}

// ================= 4B. TASK THU MIC =================
#define MIC_FRAMES_PER_PACKET 256

void micCaptureTask(void *pvParameters) {
    static int32_t rawStereo[MIC_FRAMES_PER_PACKET * 2];
    static int16_t pcm16Mono[MIC_FRAMES_PER_PACKET];

    float dcEst[2]     = {0.0f, 0.0f};
    float energyEst[2] = {0.0f, 0.0f};
    bool  initDone     = false;
    int   activeCh     = 0;

    for (;;) {
        size_t bytesRead = 0;
        esp_err_t err = i2s_read(I2S_MIC_PORT, rawStereo, sizeof(rawStereo), &bytesRead, portMAX_DELAY);
        if (err != ESP_OK || bytesRead < 8) {
            vTaskDelay(pdMS_TO_TICKS(2));
            continue;
        }
        int frames = bytesRead / (2 * sizeof(int32_t));

        bool echoGuard = (millis() - lastSpkReceiveTime) < 450;
        if (!isListeningMic || echoGuard || !hasLaptopIP || WiFi.status() != WL_CONNECTED) {
            continue;
        }

        float mean[2] = {0.0f, 0.0f};
        float dev[2]  = {0.0f, 0.0f};
        for (int i = 0; i < frames; i++) {
            mean[0] += (float)(rawStereo[2 * i]     >> 8);
            mean[1] += (float)(rawStereo[2 * i + 1] >> 8);
        }
        mean[0] /= frames;
        mean[1] /= frames;
        for (int i = 0; i < frames; i++) {
            dev[0] += fabsf((float)(rawStereo[2 * i]     >> 8) - mean[0]);
            dev[1] += fabsf((float)(rawStereo[2 * i + 1] >> 8) - mean[1]);
        }
        dev[0] /= frames;
        dev[1] /= frames;

        if (!initDone) {
            for (int c = 0; c < 2; c++) { dcEst[c] = mean[c]; energyEst[c] = dev[c]; }
            initDone = true;
        } else {
            for (int c = 0; c < 2; c++) {
                dcEst[c]     = 0.92f * dcEst[c]     + 0.08f * mean[c];
                energyEst[c] = 0.80f * energyEst[c] + 0.20f * dev[c];
            }
        }

        int prevCh = activeCh;
        if (activeCh == 0 && energyEst[1] > energyEst[0] * 2.0f) activeCh = 1;
        else if (activeCh == 1 && energyEst[0] > energyEst[1] * 2.0f) activeCh = 0;
        if (activeCh != prevCh) {
            Serial.printf("[MIC] Chuyen sang kenh %s (L=%.0f, R=%.0f)\n",
                          activeCh == 0 ? "TRAI" : "PHAI", energyEst[0], energyEst[1]);
        }

        const int shift = MIC_GAIN_SHIFT - 8;
        int32_t dc = (int32_t)dcEst[activeCh];
        for (int i = 0; i < frames; i++) {
            int32_t s24 = rawStereo[2 * i + activeCh] >> 8;
            int32_t val = (s24 - dc) >> shift;

            if (val > 28000) {
                val = 28000 + ((val - 28000) >> 2);
            } else if (val < -28000) {
                val = -28000 + ((val + 28000) >> 2);
            }
            if (val > 32767)  val = 32767;
            if (val < -32768) val = -32768;
            pcm16Mono[i] = (int16_t)val;
        }

        IPAddress ip(laptopIPRaw);
        udpMicTx.beginPacket(ip, UDP_MIC_PORT);
        udpMicTx.write((uint8_t *)pcm16Mono, frames * sizeof(int16_t));
        if (udpMicTx.endPacket()) {
            micTxCount++;
        } else {
            vTaskDelay(pdMS_TO_TICKS(50));
        }
    }
}

// ================= 4C. TASK NHẬN UDP TỪ LAPTOP =================
void udpRxTask(void *pvParameters) {
    static uint8_t buf[1025];

    for (;;) {
        int packetSize = udpAudio.parsePacket();
        if (packetSize <= 0) {
            if (hasLaptopIP && (millis() - lastLaptopAliveTime > 15000)) {
                hasLaptopIP = false;
            }
            vTaskDelay(pdMS_TO_TICKS(2));
            continue;
        }

        IPAddress senderIP = udpAudio.remoteIP();
        uint16_t senderPort = udpAudio.remotePort();
        laptopIP = senderIP;
        laptopIPRaw = (uint32_t)laptopIP;
        lastLaptopAliveTime = millis();

        if (!hasLaptopIP) {
            hasLaptopIP = true;
            Serial.printf("-> [AI SERVER] Da ket noi voi Laptop IP: %s\n", laptopIP.toString().c_str());
            if (!hasGreetedLaptop) {
                hasGreetedLaptop = true;
                lastSpkReceiveTime = millis();
                udpCtrlTx.beginPacket(laptopIP, UDP_MIC_PORT);
                udpCtrlTx.write((const uint8_t *)"CMD:BOOT", 8);
                udpCtrlTx.endPacket();
            }
        }

        int len = udpAudio.read(buf, sizeof(buf) - 1);
        if (len <= 0) continue;

        if (len >= 4 && memcmp(buf, "CMD:", 4) == 0) {
            buf[len] = '\0';
            const char *cmd = (const char *)buf;
            if (strncmp(cmd, "CMD:BEEP", 8) == 0) {
                playToneSpk(1600, 50);
            } else if (strncmp(cmd, "CMD:PAGE:", 9) == 0) {
                requestPage(atoi(cmd + 9));
            } else if (strncmp(cmd, "CMD:TXT:", 8) == 0) {
                requestText(cmd + 8);
            } else if (strncmp(cmd, "CMD:USER:", 9) == 0) {
                requestText(cmd + 9);
            } else if (strncmp(cmd, "CMD:DOOR:OPEN", 13) == 0) {
                char respBuf[40];
                if (smartKeyAuthorizeOpenDoor("CMD:DOOR:OPEN")) {
                    const char *skId = getAuthenticatedSmartKeyId();
                    snprintf(respBuf, sizeof(respBuf), "CMD:DOOR:ALLOW:%s", skId ? skId : "");
                    doorCmdValue = true;
                    doorCmdPending = true;
                    smartKeySyncPending = true;
                    uploadRequested = true;
                } else {
                    snprintf(respBuf, sizeof(respBuf), "CMD:DOOR:DENY");
                }
                udpCtrlTx.beginPacket(senderIP, senderPort);
                udpCtrlTx.write((const uint8_t *)respBuf, strlen(respBuf));
                udpCtrlTx.endPacket();
            } else if (strncmp(cmd, "CMD:DOOR:CLOSE", 14) == 0) {
                doorCmdValue = false;
                doorCmdPending = true;
                uploadRequested = true;
            }
            continue;
        }

        if (spkRingBuf != NULL) {
            if (xRingbufferSend(spkRingBuf, buf, len, pdMS_TO_TICKS(40)) == pdTRUE) {
                lastSpkReceiveTime = millis();
            } else {
                spkDropCount++;
            }
        }
    }
}

void sendBootGreetingBroadcast() {
    if (WiFi.status() != WL_CONNECTED) return;
    lastSpkReceiveTime = millis();

    IPAddress broadcastIP = WiFi.localIP();
    broadcastIP[3] = 255;

    for (int i = 0; i < 3; i++) {
        udpCtrlTx.beginPacket(broadcastIP, UDP_MIC_PORT);
        udpCtrlTx.write((const uint8_t *)"CMD:BOOT", 8);
        udpCtrlTx.endPacket();

        for (int host = 2; host <= 5; host++) {
            IPAddress targetIP = WiFi.localIP();
            if (targetIP[3] != host) {
                targetIP[3] = host;
                udpCtrlTx.beginPacket(targetIP, UDP_MIC_PORT);
                udpCtrlTx.write((const uint8_t *)"CMD:BOOT", 8);
                udpCtrlTx.endPacket();
            }
        }
        delay(20);
    }
}

// ================= 5. ĐỌC LỆNH TỪ /NhaThongMinh/DieuKhien (DÙNG CHUNG 1 PHIÊN TLS) =================
void pollControlFromFirebase() {
    static String lastSyncedReply = "";
    static int lastSyncedPage = -1;

    if (!Firebase.RTDB.getJSON(&fbdo, "/NhaThongMinh/DieuKhien")) {
        return;
    }
    FirebaseJson *json = fbdo.jsonObjectPtr();
    if (json == nullptr) return;

    FirebaseJsonData res;
    bool changed = false;
    if (json->get(res, "bat_mic_inmp441")) {
        bool v = res.to<bool>();
        if (v != isListeningMic) {
            isListeningMic = v;
            changed = true;
        }
    }
    if (json->get(res, "ai_tra_loi")) {
        String s = res.to<String>();
        if (s != lastSyncedReply) {
            lastSyncedReply = s;
            requestText(s.c_str());
            changed = true;
        }
    }
    if (json->get(res, "trang_oled")) {
        int p = res.to<int>();
        if (p != lastSyncedPage) {
            lastSyncedPage = p;
            if (p >= 0 && p <= 3) requestPage(p);
            changed = true;
        }
    }
    if (changed) requestRender();
}

// ================= 6. ĐỌC DHT22 & VẼ MẶT ROBOT AI NHẤP NHÁY MẮT =================
void readSafeDHT(DHTesp &sensor, float &temp, float &hum) {
    TempAndHumidity data = sensor.getTempAndHumidity();
    if (sensor.getStatus() == DHTesp::ERROR_NONE && !isnan(data.temperature) && !isnan(data.humidity)) {
        if (data.temperature >= -40.0 && data.temperature <= 80.0 &&
            data.humidity >= 0.0 && data.humidity <= 100.0) {
            temp = round(data.temperature * 10.0) / 10.0;
            hum  = round(data.humidity * 10.0) / 10.0;
        }
    }
}

void drawWiFiIcon(int x, int y) {
    u8g2.drawPixel(x + 3, y + 6);
    u8g2.drawCircle(x + 3, y + 6, 3, U8G2_DRAW_UPPER_LEFT | U8G2_DRAW_UPPER_RIGHT);
    u8g2.drawCircle(x + 3, y + 6, 6, U8G2_DRAW_UPPER_LEFT | U8G2_DRAW_UPPER_RIGHT);
}

void renderOLED() {
    u8g2.clearBuffer();
    unsigned long now = millis();
    bool isAISpeaking = (now - lastSpkReceiveTime < 450);

    // 1. CẢNH BÁO KHẨN CẤP KHI CÓ CHÁY, RÒ KHÍ GAS HOẶC NHIỆT ĐỘ > 40°C
    if (isFire || isGasLeak || isOverTemp) {
        u8g2.drawFrame(0, 0, 128, 64);
        u8g2.drawBox(0, 0, 128, 16);
        u8g2.setDrawColor(0);
        u8g2.setFont(u8g2_font_helvB08_tr);
        u8g2.drawStr(14, 12, "!! CANH BAO KHAN !!");
        u8g2.setDrawColor(1);

        int y = 28;
        if (isFire)     { u8g2.drawStr(8, y, "PHONG 2: CO CHAY!"); y += 11; }
        if (isGasLeak)  { u8g2.drawStr(8, y, "PHONG 3: RO KHI GAS!"); y += 11; }
        if (isOverTemp) { u8g2.drawStr(8, y, "NHIET DO > 40C!"); y += 11; }
        if (autoFanActive && y <= 62) { u8g2.drawStr(8, y, "-> DA BAT QUAT P3!"); }

        u8g2.sendBuffer();
        return;
    }

    // 2. HIỂN THỊ DỮ LIỆU KHI ĐƯỢC YÊU CẦU (Trang 0, 1, 2, 3)
    if (oledPage >= 0 && oledPage <= 3) {
        u8g2.drawFrame(0, 0, 128, 64);
        u8g2.setFont(u8g2_font_helvB08_tr);
        switch (oledPage) {
            case 0:
                u8g2.drawStr(25, 14, "[ PHONG 1 ]");
                u8g2.drawHLine(0, 18, 128);
                u8g2.setFont(u8g2_font_helvR08_tr);
                u8g2.setCursor(10, 36);
                u8g2.printf("Nhiet do : %.1f C", t1);
                u8g2.setCursor(10, 52);
                u8g2.printf("Do am    : %.1f %%", h1);
                break;

            case 1:
                u8g2.drawStr(25, 14, "[ PHONG 2 ]");
                u8g2.drawHLine(0, 18, 128);
                u8g2.setFont(u8g2_font_helvR08_tr);
                u8g2.setCursor(8, 32);
                u8g2.printf("T: %.1f C | H: %.1f %%", t2, h2);
                u8g2.setCursor(8, 50);
                u8g2.printf("Bao chay: An toan");
                break;

            case 2:
                u8g2.drawStr(25, 14, "[ PHONG 3 ]");
                u8g2.drawHLine(0, 18, 128);
                u8g2.setFont(u8g2_font_helvR08_tr);
                u8g2.setCursor(8, 32);
                u8g2.printf("T: %.1f C | H: %.1f %%", t3, h3);
                u8g2.setCursor(8, 50);
                u8g2.printf("Khi Gas : An toan (%d)", gasAO);
                break;

            case 3: {
                int rainPercent = map(constrain(rainAO, 0, 4095), 4095, 0, 0, 100);
                u8g2.drawStr(16, 14, "[ NGOAI SAN ]");
                u8g2.drawHLine(0, 18, 128);
                u8g2.setFont(u8g2_font_helvR08_tr);
                u8g2.setCursor(8, 36);
                u8g2.printf("Thoi tiet: %s", isRaining ? "CO MUA" : "Khong mua");
                u8g2.setCursor(8, 52);
                u8g2.printf("Do am mua: %d %%", rainPercent);
                break;
            }
        }
        u8g2.sendBuffer();
        return;
    }

    // 3. MẶC ĐỊNH (oledPage == 4): KHUÔN MẶT ROBOT AI NHẤP NHÁY MẮT
    u8g2.setFont(u8g2_font_6x10_tf);
    if (WiFi.status() == WL_CONNECTED) {
        drawWiFiIcon(3, 2);
    } else {
        u8g2.drawStr(3, 9, "x");
    }
    if (isAISpeaking) {
        u8g2.drawStr(15, 9, "AI dang noi...");
    } else {
        u8g2.drawStr(15, 9, "Dang lang nghe...");
    }
    u8g2.setCursor(104, 9);
    u8g2.printf("%.0fC", t1);

    int leftEyeX  = 34 + eyeLookOffsetX;
    int rightEyeX = 74 + eyeLookOffsetX;

    if (isAISpeaking) {
        int bounce = ((now / 140) % 2 == 0) ? 0 : 2;
        u8g2.drawRBox(leftEyeX, 17 + bounce, 20, 10, 4);
        u8g2.drawRBox(rightEyeX, 17 + bounce, 20, 10, 4);
        u8g2.setDrawColor(0);
        u8g2.drawBox(leftEyeX + 3, 24 + bounce, 14, 3);
        u8g2.drawBox(rightEyeX + 3, 24 + bounce, 14, 3);
        u8g2.setDrawColor(1);
    } else if (isEyeBlinking) {
        u8g2.drawRBox(leftEyeX, 22, 20, 3, 1);
        u8g2.drawRBox(rightEyeX, 22, 20, 3, 1);
    } else {
        u8g2.drawRBox(leftEyeX, 14, 20, 15, 6);
        u8g2.drawRBox(rightEyeX, 14, 20, 15, 6);
    }

    u8g2.setFont(u8g2_font_5x8_tf);
    int maxChars = 24;
    String line1 = aiLastReply.substring(0, min((int)aiLastReply.length(), maxChars));
    line1.trim();
    int w1 = u8g2.getStrWidth(line1.c_str());
    u8g2.setCursor(max(2, (128 - w1) / 2), 46);
    u8g2.print(line1);

    if (aiLastReply.length() > maxChars) {
        String line2 = aiLastReply.substring(maxChars, min((int)aiLastReply.length(), maxChars * 2));
        line2.trim();
        int w2 = u8g2.getStrWidth(line2.c_str());
        u8g2.setCursor(max(2, (128 - w2) / 2), 58);
        u8g2.print(line2);
    }

    u8g2.sendBuffer();
}

// ================= 6B. ĐIỀU KHIỂN TRANG OLED & LOGIC TỰ BẬT QUẠT PHÒNG 3 =================
void showDataPageTemporarily(int page) {
    if (page >= 0 && page <= 3) {
        oledPage = page;
        dataPageShownTime = millis();
        renderOLED();
    } else {
        oledPage = 4;
        renderOLED();
    }
}

void detectDataPageFromReply(const String &replyText) {
    String lower = replyText;
    lower.toLowerCase();
    // Không nhảy sang bảng thông số nếu chỉ là câu xác nhận bật/tắt đèn hoặc quạt
    if (lower.indexOf("bat den") >= 0 || lower.indexOf("tat den") >= 0 ||
        lower.indexOf("bat quat") >= 0 || lower.indexOf("tat quat") >= 0) {
        return;
    }
    if (lower.indexOf("phong 1") >= 0) {
        showDataPageTemporarily(0);
    } else if (lower.indexOf("phong 2") >= 0 || lower.indexOf("bao chay") >= 0) {
        showDataPageTemporarily(1);
    } else if (lower.indexOf("phong 3") >= 0 || lower.indexOf("khi ga") >= 0) {
        showDataPageTemporarily(2);
    } else if (lower.indexOf("ngoai san") >= 0 || lower.indexOf("thoi tiet") >= 0 || lower.indexOf("mua") >= 0) {
        showDataPageTemporarily(3);
    }
}

void processUiRequests() {
    int page = -1;
    bool hasText = false;
    bool needRender = false;
    char textBuf[UI_TEXT_MAX];

    portENTER_CRITICAL(&uiMux);
    page = pendingPage;
    pendingPage = -1;
    if (pendingText) {
        memcpy(textBuf, pendingTextBuf, UI_TEXT_MAX);
        pendingText = false;
        hasText = true;
    }
    needRender = pendingRender;
    pendingRender = false;
    portEXIT_CRITICAL(&uiMux);

    if (hasText) {
        textBuf[UI_TEXT_MAX - 1] = '\0';
        aiLastReply = String(textBuf);
        detectDataPageFromReply(aiLastReply);
        needRender = true;
    }
    if (page >= 0) {
        showDataPageTemporarily(page);
        needRender = false;
    }
    if (needRender) {
        renderOLED();
    }
}

void updateAutoFanLogic() {
    bool overNow = (t1 > TEMP_FAN_ON_C) || (t2 > TEMP_FAN_ON_C) || (t3 > TEMP_FAN_ON_C);
    bool safeTempNow = (t1 < TEMP_FAN_OFF_C) && (t2 < TEMP_FAN_OFF_C) && (t3 < TEMP_FAN_OFF_C);
    isOverTemp = overNow;

    // Quá nhiệt (>40°C) HOẶC rò rỉ khí gas -> lập tức gửi lệnh bật quạt vào /NhaThongMinh/Phong3/trang_thai_quat
    if ((isOverTemp || isGasLeak) && !autoFanActive) {
        autoFanActive = true;
        fanCmdValue = true;
        fanCmdPending = true;
        uploadRequested = true;
        Serial.printf("[CANH BAO] Qua nhiet (%d) / Ro gas (%d) -> LAP TUC BAT QUAT PHONG 3!\n",
                      (int)isOverTemp, (int)isGasLeak);
        renderOLED();
    }
    // Khi an toàn trở lại (nhiệt độ < 38°C và hết gas) -> nhả cờ & tự tắt quạt nếu bật AUTO_FAN_OFF_SAFE
    else if (autoFanActive && safeTempNow && !isGasLeak) {
        autoFanActive = false;
        if (AUTO_FAN_OFF_SAFE) {
            fanCmdValue = false;
            fanCmdPending = true;
            uploadRequested = true;
            Serial.println("[AN TOAN] Nhiet do < 38C & het gas -> Tu dong tat quat Phong 3.");
        }
        renderOLED();
    }
}

// ================= 7. FIREBASE /NhaThongMinh (ĐÈN 1 P1, ĐÈN 2 P2, QUẠT P3) =================
void ensureControlKeyExists(const char *path, bool defaultVal) {
    if (!Firebase.RTDB.pathExisted(&fbdo, path)) {
        Firebase.RTDB.setBool(&fbdo, path, defaultVal);
    }
}

bool sendUrgentFanCommand(bool turnOn) {
    FirebaseJson jP3, jCtrl;
    jP3.set("trang_thai_quat", turnOn);
    jCtrl.set("ai_tra_loi", turnOn
        ? (isGasLeak ? "RO GAS! BAT QUAT P3" : "NHIET >40C! QUAT P3")
        : "An toan - Da tat quat");

    bool okFan = Firebase.RTDB.updateNodeSilent(&fbdo, "/NhaThongMinh/Phong3", &jP3);
    Firebase.RTDB.updateNodeSilent(&fbdo, "/NhaThongMinh/DieuKhien", &jCtrl);

    if (okFan) {
        Serial.printf("-> [AUTO QUAT] Da ghi /NhaThongMinh/Phong3/trang_thai_quat = %s!\n", turnOn ? "true" : "false");
        return true;
    }
    Serial.print("-> [AUTO QUAT LOI]: ");
    Serial.println(fbdo.errorReason());
    return false;
}

bool syncSmartKeyStatusToFirebase(bool authNow, const char *skId) {
    FirebaseJson jSys;
    jSys.set("smartkey_xac_thuc", authNow);
    jSys.set("smartkey_id", authNow && skId ? skId : "");
    return Firebase.RTDB.updateNodeSilent(&fbdo, "/NhaThongMinh/HeThong", &jSys);
}

bool sendUrgentDoorCommand(bool openDoor) {
    if (openDoor) {
        const char *skId = getAuthenticatedSmartKeyId();
        if (!syncSmartKeyStatusToFirebase(true, skId)) {
            Serial.print("-> [SMARTKEY FB LOI]: ");
            Serial.println(fbdo.errorReason());
            return false;
        }
    }
    FirebaseJson jCtrl;
    jCtrl.set("nguon_lenh_cua", "ai_voice");
    jCtrl.set("trang_thai_cua", openDoor);
    bool ok = Firebase.RTDB.updateNodeSilent(&fbdo, "/NhaThongMinh/DieuKhien", &jCtrl);
    if (ok) {
        Serial.printf("-> [DOOR] Da ghi /NhaThongMinh/DieuKhien/trang_thai_cua = %s!\n",
                      openDoor ? "true" : "false");
        return true;
    }
    Serial.print("-> [DOOR LOI]: ");
    Serial.println(fbdo.errorReason());
    return false;
}

bool uploadAllToFirebase() {
    int firePercent = map(constrain(flameAO, 0, 4095), 4095, 0, 0, 100);
    int rainPercent = map(constrain(rainAO, 0, 4095), 4095, 0, 0, 100);
    int gasPercent  = map(constrain(gasAO, 0, 4095), 0, 4095, 0, 100);
    bool fire = isFire, gas = isGasLeak, rain = isRaining;

    FirebaseJson jP1, jP2, jP3, jNT;

    // Phòng 1: Cập nhật cảm biến (giữ nguyên trang_thai_den_1 để bật/tắt thủ công)
    jP1.set("nhiet_do", t1);
    jP1.set("do_am", h1);

    // Phòng 2: Cập nhật cảm biến (giữ nguyên trang_thai_den_2 để bật/tắt thủ công)
    jP2.set("nhiet_do", t2);
    jP2.set("do_am", h2);
    jP2.set("co_chay", fire);
    jP2.set("canh_bao_chay", fire ? "CẢNH BÁO: CÓ CHÁY!" : "An toàn");
    jP2.set("cuong_do_lua_phan_tram", firePercent);

    // Phòng 3: Cập nhật cảm biến (giữ nguyên trang_thai_quat để bật/tắt thủ công)
    jP3.set("nhiet_do", t3);
    jP3.set("do_am", h3);
    jP3.set("ro_ri_gas", gas);
    jP3.set("canh_bao_gas", gas ? "CẢNH BÁO: RÒ RỈ KHÍ GAS!" : "An toàn");
    jP3.set("nong_do_gas_phan_tram", gasPercent);
    jP3.set("gas_analog", gasAO);

    // Ngoài trời: Cảm biến mưa
    jNT.set("co_mua", rain);
    jNT.set("trang_thai_mua", rain ? "Có mưa" : "Không mưa");
    jNT.set("muc_do_mua_phan_tram", rainPercent);

    bool ok1 = Firebase.RTDB.updateNodeSilent(&fbdo, "/NhaThongMinh/Phong1",    &jP1);
    bool ok2 = Firebase.RTDB.updateNodeSilent(&fbdo, "/NhaThongMinh/Phong2",    &jP2);
    bool ok3 = Firebase.RTDB.updateNodeSilent(&fbdo, "/NhaThongMinh/Phong3",    &jP3);
    bool ok4 = Firebase.RTDB.updateNodeSilent(&fbdo, "/NhaThongMinh/NgoaiTroi", &jNT);

    if (ok1 && ok2 && ok3 && ok4) {
        Serial.println("-> [Firebase OK] Da cap nhat Phong1, Phong2, Phong3 & NgoaiTroi!");
        return true;
    }
    Serial.print("-> [Firebase LOI]: ");
    Serial.println(fbdo.errorReason());
    return false;
}

static bool fbConfigDone = false;
static bool fbSignedUp = false;
static bool fbBegun = false;
static bool fbCtrlInit = false;

bool firebaseInitStep() {
    if (!fbConfigDone) {
        fbdo.setBSSLBufferSize(2048, 1024);
        fbdo.setResponseSize(1024);

        config.api_key = API_KEY;
        config.database_url = DATABASE_URL;
        config.timeout.serverResponse = 8 * 1000;
        config.timeout.socketConnection = 8 * 1000;
        fbConfigDone = true;
    }

    if (!fbSignedUp) {
        if (Firebase.signUp(&config, &auth, "", "")) {
            Serial.println("Ket noi Firebase thanh cong!");
            fbSignedUp = true;
            signupOK = true;
        } else {
            Serial.printf("Loi Firebase SignUp: %s\n", config.signer.signupError.message.c_str());
            return false;
        }
    }

    if (!fbBegun) {
        config.token_status_callback = tokenStatusCallback;
        Firebase.begin(&config, &auth);
        Firebase.reconnectWiFi(false);
        fbBegun = true;
    }

    if (!Firebase.ready()) return false;

    if (!fbCtrlInit) {
        FirebaseJson initCtrl;
        initCtrl.set("bat_mic_inmp441", true);
        initCtrl.set("ai_tra_loi", "Chao mung Nha Thong Minh");
        initCtrl.set("trang_oled", 4);
        if (!Firebase.RTDB.updateNode(&fbdo, "/NhaThongMinh/DieuKhien", &initCtrl)) {
            Serial.printf("Loi khoi tao DieuKhien: %s\n", fbdo.errorReason().c_str());
            return false;
        }

        // Lưu IP ESP32 để ai_server.py tự tìm khi đổi IP
        Firebase.RTDB.setString(&fbdo, "/NhaThongMinh/HeThong/esp32_ip", WiFi.localIP().toString());
        syncSmartKeyStatusToFirebase(isSmartKeyAuthenticated(), getAuthenticatedSmartKeyId());

        // Tạo sẵn các trường bật/tắt thủ công nếu chưa có trên Firebase (không ghi đè giá trị hiện tại)
        ensureControlKeyExists("/NhaThongMinh/Phong1/trang_thai_den_1", false);
        ensureControlKeyExists("/NhaThongMinh/Phong2/trang_thai_den_2", false);
        ensureControlKeyExists("/NhaThongMinh/Phong3/trang_thai_quat",  false);
        ensureControlKeyExists("/NhaThongMinh/DieuKhien/trang_thai_cua",       false);
        ensureControlKeyExists("/NhaThongMinh/DieuKhien/trang_thai_relay_4",   false);
        ensureControlKeyExists("/NhaThongMinh/DieuKhien/che_do_tu_dong",       true);
        ensureControlKeyExists("/NhaThongMinh/DieuKhien/thu_quan_ao_thu_cong", false);

        fbCtrlInit = true;
    }
    return true;
}

void firebaseTask(void *pvParameters) {
    unsigned long lastInitTry = 0;
    unsigned long lastUpload = 0;
    unsigned long lastCtrlPoll = 0;
    unsigned long nextAllowed = 0;
    int failCount = 0;

    for (;;) {
        if (WiFi.status() != WL_CONNECTED) {
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }
        unsigned long now = millis();

        if (!(fbSignedUp && fbBegun && fbCtrlInit)) {
            if (lastInitTry == 0 || now - lastInitTry >= 8000) {
                lastInitTry = now;
                firebaseInitStep();
            }
            vTaskDelay(pdMS_TO_TICKS(500));
            continue;
        }

        if (!Firebase.ready()) {
            vTaskDelay(pdMS_TO_TICKS(300));
            continue;
        }

        // ƯU TIÊN CAO NHẤT: Gửi lệnh BẬT/TẮT quạt Phòng 3 khẩn cấp ngay lập tức
        if (fanCmdPending) {
            bool targetVal = fanCmdValue;
            if (sendUrgentFanCommand(targetVal)) {
                if (fanCmdValue == targetVal) {
                    fanCmdPending = false;
                }
            } else {
                vTaskDelay(pdMS_TO_TICKS(500));
                continue;
            }
        }

        if (doorCmdPending) {
            bool targetDoor = doorCmdValue;
            if (sendUrgentDoorCommand(targetDoor)) {
                if (doorCmdValue == targetDoor) {
                    doorCmdPending = false;
                    if (targetDoor) smartKeySyncPending = false;
                }
            } else {
                vTaskDelay(pdMS_TO_TICKS(500));
                continue;
            }
        }

        if (smartKeySyncPending) {
            bool authNow = isSmartKeyAuthenticated();
            if (syncSmartKeyStatusToFirebase(authNow, getAuthenticatedSmartKeyId())) {
                smartKeySyncPending = false;
                Serial.printf("-> [SMARTKEY FB] smartkey_xac_thuc = %s (%s)\n",
                              authNow ? "true" : "false",
                              authNow ? getAuthenticatedSmartKeyId() : "-");
            } else {
                vTaskDelay(pdMS_TO_TICKS(500));
                continue;
            }
        }

        bool due    = (now - lastUpload >= FIREBASE_PERIOD_MS);
        bool urgent = uploadRequested;
        if ((due || urgent) && now >= nextAllowed) {
            uploadRequested = false;
            lastUpload = now;
            if (uploadAllToFirebase()) {
                failCount = 0;
                nextAllowed = now + FIREBASE_MIN_GAP_MS;
            } else {
                if (failCount < 4) failCount++;
                unsigned long backoff = 2000UL << failCount;
                if (backoff > 30000UL) backoff = 30000UL;
                nextAllowed = now + backoff;
                uploadRequested = true;
            }
        } else if (now - lastCtrlPoll >= 2500) {
            lastCtrlPoll = now;
            pollControlFromFirebase();
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

// ================= 8. WIFI: KẾT NỐI & TỰ KẾT NỐI LẠI =================
void onWiFiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
    if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
        int r = info.wifi_sta_disconnected.reason;
        Serial.printf("[WIFI] Mat ket noi, ma loi = %d", r);
        if (r == 201) Serial.print(" (KHONG THAY MANG: Mo man hinh Diem truy cap ca nhan tren iPhone & bat 2.4GHz)");
        else if (r == 202 || r == 15 || r == 204) Serial.print(" (Sai mat khau hoac bat tay that bai)");
        else if (r == 200) Serial.print(" (Mat beacon: song yeu hoac AP tat)");
        Serial.println();
    }
}

bool pickWiFiFromScan(int n, const char*& outSsid, const char*& outPass) {
    bool hasPrimary = false;
    bool hasFallback = false;
    for (int i = 0; i < n; i++) {
        String s = WiFi.SSID(i);
        if (s == WIFI_SSID) hasPrimary = true;
        else if (s == WIFI_FALLBACK_SSID) hasFallback = true;
    }
    WiFi.scanDelete();

    if (hasPrimary) {
        outSsid = WIFI_SSID;
        outPass = WIFI_PASSWORD;
        Serial.printf("[WIFI] Tim thay mang: %s\n", outSsid);
        return true;
    }
    if (hasFallback) {
        outSsid = WIFI_FALLBACK_SSID;
        outPass = WIFI_FALLBACK_PASSWORD;
        Serial.printf("[WIFI] Khong thay %s -> chuyen sang mang: %s\n", WIFI_SSID, outSsid);
        return true;
    }
    Serial.printf("[WIFI] Khong thay mang %s hoac %s (quet duoc %d mang)\n", WIFI_SSID, WIFI_FALLBACK_SSID, n);
    return false;
}

void wifiWatchdog(unsigned long now) {
    static unsigned long lastCheck = 0, downSince = 0, lastKick = 0;
    static bool scanning = false;
    if (now - lastCheck < 2000) return;
    lastCheck = now;

    if (WiFi.status() == WL_CONNECTED) {
        downSince = 0;
        if (scanning) {
            WiFi.scanDelete();
            scanning = false;
        }
        return;
    }
    if (downSince == 0) downSince = now;

    if (scanning) {
        int n = WiFi.scanComplete();
        if (n == WIFI_SCAN_RUNNING) {
            if (now - lastKick < 15000) return;
            WiFi.scanDelete();
            scanning = false;
            return;
        }
        scanning = false;
        const char* ssid = nullptr;
        const char* pass = nullptr;
        if (n >= 0 && pickWiFiFromScan(n, ssid, pass)) {
            lastKick = now;
            Serial.printf("[WIFI] Thu ket noi lai '%s'...\n", ssid);
            WiFi.begin(ssid, pass);
        } else {
            WiFi.scanDelete();
        }
        return;
    }

    if (now - downSince > 12000 && now - lastKick > 10000) {
        lastKick = now;
        Serial.println("[WIFI] Mat ket noi -> quet mang Wi-Fi...");
        WiFi.disconnect();
        if (WiFi.scanNetworks(true) == WIFI_SCAN_RUNNING) {
            scanning = true;
        }
    }
}

void connectWiFiAtBoot() {
    WiFi.mode(WIFI_STA);
    WiFi.persistent(false);
    WiFi.setAutoReconnect(true);
    WiFi.setSleep(true); // Bat buoc bat Modem Sleep (WIFI_PS_MIN_MODEM) khi chay chung Wi-Fi + BLE
    WiFi.setTxPower(WIFI_TX_POWER);
    WiFi.onEvent(onWiFiEvent);

    for (int attempt = 1; attempt <= 3 && WiFi.status() != WL_CONNECTED; attempt++) {
        Serial.printf("[WIFI] Quet mang Wi-Fi (lan %d/3)...\n", attempt);
        WiFi.disconnect();
        delay(100);
        int n = WiFi.scanNetworks();

        const char* ssid = nullptr;
        const char* pass = nullptr;
        if (!pickWiFiFromScan(n, ssid, pass)) {
            delay(1500);
            continue;
        }

        Serial.printf("Dang ket noi Wi-Fi '%s' (lan %d/3)", ssid, attempt);
        WiFi.begin(ssid, pass);
        unsigned long t0 = millis();
        while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000) {
            delay(250);
            Serial.print(".");
        }
        Serial.println();
        if (WiFi.status() != WL_CONNECTED) {
            WiFi.disconnect();
            delay(500);
        }
    }

    if (WiFi.status() == WL_CONNECTED) {
        Serial.printf("Da ket noi Wi-Fi (%s)! IP: ", WiFi.SSID().c_str());
        Serial.print(WiFi.localIP());
        Serial.printf(" | RSSI: %d dBm\n", WiFi.RSSI());
    } else {
        Serial.println("CHUA ket noi duoc Wi-Fi - he thong van chay va se tu thu lai.");
    }
}

// ================= 9. SETUP & LOOP =================
void setup() {
    setCpuFrequencyMhz(CPU_FREQ_MHZ);
    Serial.begin(115200);
    delay(200);
    Serial.printf("\n[BOOT] reset_reason=%d | heap=%u | maxblk=%u\n",
                  (int)esp_reset_reason(), (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMaxAllocHeap());

    pinMode(FLAME_DO_PIN, INPUT_PULLUP);
    pinMode(GAS_DO_PIN, INPUT_PULLUP);
    pinMode(RAIN_DO_PIN, INPUT_PULLUP);

    dht1.setup(DHT1_PIN, DHTesp::DHT22);
    dht2.setup(DHT2_PIN, DHTesp::DHT22);
    dht3.setup(DHT3_PIN, DHTesp::DHT22);

    smartKeyInit();

    setupSpeakerI2S();
    setupMicI2S();
    playToneSpk(1000, 120);

    Wire.begin(OLED_SDA, OLED_SCL);
    Wire.setClock(400000);
    u8g2.begin();
    renderOLED();

    connectWiFiAtBoot();

    udpAudio.begin(UDP_SPK_PORT);
    playToneSpk(1500, 150);

    readSafeDHT(dht1, t1, h1);
    readSafeDHT(dht2, t2, h2);
    readSafeDHT(dht3, t3, h3);
    oledPage = 4;
    renderOLED();

    sendBootGreetingBroadcast();

    xTaskCreatePinnedToCore(micCaptureTask, "MicTask",   5120,  NULL, 3, NULL, 1);
    xTaskCreatePinnedToCore(udpRxTask,      "UdpRxTask", 5120,  NULL, 5, NULL, 0);
    xTaskCreatePinnedToCore(firebaseTask,   "FbTask",    10240, NULL, 1, NULL, 1);

    uploadRequested = true;
}

void loop() {
    unsigned long now = millis();

    // ================= 0. XỬ LÝ YÊU CẦU GIAO DIỆN & GIÁM SÁT WIFI =================
    processUiRequests();
    wifiWatchdog(now);
    smartKeySetPaused(now - lastSpkReceiveTime < 1500);
    smartKeyLoop();
    bool skAuthNow = isSmartKeyAuthenticated();
    if (skAuthNow != prevSmartKeyAuth) {
        prevSmartKeyAuth = skAuthNow;
        smartKeySyncPending = true;
    }

    // ================= 1. HIỆU ỨNG NHẤP NHÁY MẮT AI & TỰ QUAY VỀ MẶT AI =================
    if (oledPage != 4 && (now - dataPageShownTime >= DATA_DISPLAY_DURATION)) {
        oledPage = 4;
        eyeLookOffsetX = 0;
        renderOLED();
    }

    if (oledPage == 4) {
        bool isSpeaking = (now - lastSpkReceiveTime < 450);
        if (isSpeaking) {
            if (now - lastFaceAnimTime >= 200) {
                lastFaceAnimTime = now;
                renderOLED();
            }
        } else {
            if (!isEyeBlinking && (now - lastEyeBlinkTime >= nextBlinkInterval)) {
                isEyeBlinking = true;
                lastEyeBlinkTime = now;
                renderOLED();
            } else if (isEyeBlinking && (now - lastEyeBlinkTime >= 160)) {
                isEyeBlinking = false;
                lastEyeBlinkTime = now;
                int r = random(0, 10);
                if (r < 2) {
                    nextBlinkInterval = 220;
                } else {
                    nextBlinkInterval = random(2200, 4200);
                    eyeLookOffsetX = (r == 3) ? -4 : ((r == 4) ? 4 : 0);
                }
                renderOLED();
            }
        }
    }

    // ================= 2. ĐỌC CẢM BIẾN LỬA, GAS, MƯA MỖI 50 ms =================
    if (now - lastSensorTime >= SENSOR_PERIOD_MS) {
        lastSensorTime = now;

        flameAO = analogRead(FLAME_AO_PIN);
        gasAO   = analogRead(GAS_AO_PIN);
        rainAO  = analogRead(RAIN_AO_PIN);

        static int fireFilterCount = 0;
        static int gasFilterCount  = 0;

        if (digitalRead(FLAME_DO_PIN) == LOW && flameAO < 3200) {
            if (fireFilterCount < 15) fireFilterCount++;
        } else {
            fireFilterCount = 0;
        }
        isFire = (fireFilterCount >= 10);

        if (now > 20000 && digitalRead(GAS_DO_PIN) == LOW && gasAO > 1200) {
            if (gasFilterCount < 15) gasFilterCount++;
        } else {
            gasFilterCount = 0;
        }
        isGasLeak = (gasFilterCount >= 10);

        isRaining = (digitalRead(RAIN_DO_PIN) == LOW);

        updateAutoFanLogic();

        if ((isFire || isGasLeak) && (now - lastAlarmBeepTime >= 1000)) {
            lastAlarmBeepTime = now;
            playToneSpk(2200, 200);
        }
    }

    // ================= 3. ĐỌC DHT22 LUÂN PHIÊN =================
    if (now - lastDHTReadTime >= DHT_STEP_MS) {
        lastDHTReadTime = now;
        static int dhtIdx = 0;
        if (dhtIdx == 0) readSafeDHT(dht1, t1, h1);
        else if (dhtIdx == 1) readSafeDHT(dht2, t2, h2);
        else readSafeDHT(dht3, t3, h3);
        dhtIdx = (dhtIdx + 1) % 3;

        updateAutoFanLogic();

        if (dhtIdx == 0) {
            Serial.printf("P1[%.1fC, %.1f%%] | P2[%.1fC, %.1f%%, Chay:%d] | P3[%.1fC, %.1f%%, Gas:%d] | Mua:%d | AutoQuatP3:%d\n",
                          t1, h1, t2, h2, (int)isFire, t3, h3, (int)isGasLeak, (int)isRaining, (int)autoFanActive);
            if (oledPage != 4) {
                renderOLED();
            }
        }
    }

    // ================= 4. BÁO TASK FIREBASE KHI CÓ BIẾN ĐỘNG =================
    bool stateChanged = (isFire != prevFire) || (isGasLeak != prevGas) || (isRaining != prevRain) || (isOverTemp != prevOverTemp);
    if (stateChanged) {
        prevFire = isFire;
        prevGas  = isGasLeak;
        prevRain = isRaining;
        prevOverTemp = isOverTemp;
        uploadRequested = true;
        renderOLED();
    }

    // ================= 5. IN TÌNH TRẠNG HỆ THỐNG =================
    if (now - lastStatusPrint >= STATUS_PRINT_MS) {
        lastStatusPrint = now;
        Serial.printf("[SYS] heap=%u min=%u maxblk=%u | WiFi=%s RSSI=%d | SmartKey=%s | mic=%d lap=%d micPkt=%u | chip=%.0fC | cpu=%dMHz | loaGoiMat=%u | up=%lus\n",
                      (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMinFreeHeap(), (unsigned)ESP.getMaxAllocHeap(),
                      WiFi.status() == WL_CONNECTED ? "OK" : "MAT", WiFi.RSSI(),
                      isSmartKeyAuthenticated() ? getAuthenticatedSmartKeyId() : "CHUA",
                      (int)isListeningMic, (int)hasLaptopIP, (unsigned)micTxCount,
                      temperatureRead(), (int)getCpuFrequencyMhz(), (unsigned)spkDropCount, now / 1000);
    }

    delay(2);
}