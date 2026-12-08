import socket
import wave
import io
import os
import re
import json
import base64
import difflib
import queue
import random
import shutil
import subprocess
import time
import math
import struct
import threading
import unicodedata
from array import array
from collections import deque
from datetime import datetime

import requests
import speech_recognition as sr
from gtts import gTTS
from pydub import AudioSegment

# ================= 0. CẤU HÌNH FFMPEG =================
FFMPEG_CANDIDATES = [
    r"C:\Users\Admin\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin\ffmpeg.exe",
    r"C:\Users\Admin\AppData\Local\Microsoft\WinGet\Links\ffmpeg.exe",
    r"C:\Users\ADMIN\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.0.2-full_build\bin\ffmpeg.exe",
    r"C:\Users\ADMIN\ffmpeg\bin\ffmpeg.exe",
    r"C:\ffmpeg\bin\ffmpeg.exe",
]

FFMPEG_EXE = "ffmpeg"


def setup_ffmpeg():
    global FFMPEG_EXE
    for path in FFMPEG_CANDIDATES:
        if os.path.isfile(path):
            bin_dir = os.path.dirname(path)
            if bin_dir not in os.environ.get("PATH", ""):
                os.environ["PATH"] = bin_dir + os.pathsep + os.environ.get("PATH", "")
            AudioSegment.converter = path
            FFMPEG_EXE = path
            probe = os.path.join(bin_dir, "ffprobe.exe")
            if os.path.isfile(probe):
                AudioSegment.ffprobe = probe
            print(f"✅ Dùng ffmpeg: {path}")
            return
    found = shutil.which("ffmpeg")
    if found:
        AudioSegment.converter = found
        FFMPEG_EXE = found
        probe = shutil.which("ffprobe")
        if probe:
            AudioSegment.ffprobe = probe
        print(f"✅ Dùng ffmpeg trong PATH: {found}")
    else:
        print("⚠️ Không tìm thấy ffmpeg! Hãy kiểm tra lại FFMPEG_CANDIDATES.")


setup_ffmpeg()

# ================= 1. CẤU HÌNH HỆ THỐNG =================
ESP32_IP = "172.20.10.4"
UDP_MIC_PORT = 4444       # Cổng nhận âm thanh liên tục từ Micro INMP441
UDP_SPK_PORT = 4445       # Cổng gửi âm thanh ra Loa MAX98357A

FIREBASE_URL = "https://doan2-13598-default-rtdb.firebaseio.com/NhaThongMinh"

WELCOME_TEXT = "Chào mừng đến với hệ thống nhà thông minh."

# ---- Cấu hình AI hội thoại ----
GEMINI_API_KEY = os.environ.get(
    "GEMINI_API_KEY",
    "AQ.Ab8RN6IX-Swek6zM0IHZTaTSHJtAKRH2SIMwikhYfUkn4HMGPw"
).strip()
FALLBACK_GEMINI_KEY = "AIzaSyBVm44sWtW23fV3T0n3WpqQjgxZrSwxGpY"

GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash-lite")
GEMINI_MODEL_CANDIDATES = [
    "gemini-2.5-flash-lite",
    "gemini-2.0-flash",
    "gemini-2.0-flash-lite",
    "gemini-3.0-flash",
    "gemini-1.5-flash",
]

AI_TIMEOUT_SEC = 18
THINKING_FILLER_AFTER = 1.4
FAST_MAX_WORDS = 7
HISTORY_TURNS = 6

# ---- Biệt danh & chế độ trò chuyện ----
DEFAULT_ASSISTANT_NAME = "Meimei"
PROFILE_FILE = "assistant_profile.json"
WAKE_NAME_REQUIRED = False         # False: Nói câu nào cũng nhận ngay
CONVERSATION_WINDOW_SEC = 30
FAST_COMMANDS_NEED_NAME = False

# ---- Ghi âm & phát hiện giọng nói (VAD) ----
STT_ENGINE = "google"
VAD_SILENCE_FINISH_SEC = 1.15
VAD_MIN_SPEECH_SEC = 0.25
VAD_MAX_RECORD_SEC = 10.0
VAD_START_FACTOR = 2.2
VAD_END_FACTOR = 1.3
VAD_MIN_START_RMS = 180
VAD_MIN_END_RMS = 90
VAD_START_CONFIRM_CHUNKS = 1
VAD_PRE_ROLL_CHUNKS = 20
NORMALIZE_TARGET_RMS = 6500
NORMALIZE_MAX_GAIN = 25.0

DEBUG_SAVE_AUDIO = True
DEBUG_AUDIO_DIR = "debug_audio"
DEBUG_KEEP_FILES = 30

udp_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
udp_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
udp_sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
udp_sock.bind(("0.0.0.0", UDP_MIC_PORT))
udp_sock.settimeout(0.1)

http_session = requests.Session()
recognizer = sr.Recognizer()
cached_firebase_data = {}
ack_pcm_cache = {}
chat_history = deque(maxlen=HISTORY_TURNS * 2)

is_speaking_now = False
stop_playback_flag = False
current_ffmpeg_proc = None
last_boot_greet_time = 0


# ================= 1B. BỘ LỊCH VẠN NIÊN (THỨ, NGÀY, THÁNG, GIỜ & ÂM LỊCH VIỆT NAM) =================
WEEKDAY_VN = {
    0: "Thứ hai",
    1: "Thứ ba",
    2: "Thứ tư",
    3: "Thứ năm",
    4: "Thứ sáu",
    5: "Thứ bảy",
    6: "Chủ nhật",
}


def _jd_from_date(dd, mm, yy):
    a = (14 - mm) // 12
    y = yy + 4800 - a
    m = mm + 12 * a - 3
    jd = dd + (153 * m + 2) // 5 + 365 * y + y // 4 - y // 100 + y // 400 - 32045
    if jd < 2299161:
        jd = dd + (153 * m + 2) // 5 + 365 * y + y // 4 - 32083
    return jd


def _new_moon(k):
    T = k / 1236.85
    T2 = T * T
    T3 = T2 * T
    dr = math.pi / 180.0
    Jd1 = 2415020.75933 + 29.53058868 * k + 0.0001178 * T2 - 0.000000155 * T3
    Jd1 += 0.00033 * math.sin((166.56 + 132.87 * T - 0.009173 * T2) * dr)
    M = 359.2242 + 29.10535608 * k - 0.0000333 * T2 - 0.00000347 * T3
    Mpr = 306.0253 + 385.81691806 * k + 0.0107306 * T2 + 0.00001236 * T3
    F = 21.2964 + 390.67050646 * k - 0.0016528 * T2 - 0.00000239 * T3
    C1 = (0.1734 - 0.000393 * T) * math.sin(M * dr) + 0.0021 * math.sin(2 * dr * M)
    C1 = C1 - 0.4068 * math.sin(Mpr * dr) + 0.0161 * math.sin(dr * 2 * Mpr)
    C1 -= 0.0004 * math.sin(dr * 3 * Mpr)
    C1 = C1 + 0.0104 * math.sin(dr * 2 * F) - 0.0051 * math.sin(dr * (M + Mpr))
    C1 = C1 - 0.0074 * math.sin(dr * (M - Mpr)) + 0.0004 * math.sin(dr * (2 * F + M))
    C1 = C1 - 0.0004 * math.sin(dr * (2 * F - M)) - 0.0006 * math.sin(dr * (2 * F + Mpr))
    C1 += 0.0010 * math.sin(dr * (2 * F - Mpr)) + 0.0005 * math.sin(dr * (2 * Mpr + M))
    deltat = 0
    if T < -11:
        deltat = 0.001 + 0.000839 * T + 0.0002261 * T2 - 0.00000845 * T3 - 0.000000081 * T * T3
    else:
        deltat = -0.000278 + 0.000265 * T + 0.000262 * T2
    return Jd1 + C1 - deltat


def _sun_longitude(jdn):
    T = (jdn - 2451545.0) / 36525.0
    T2 = T * T
    dr = math.pi / 180.0
    M = 357.52910 + 35999.05030 * T - 0.0001559 * T2 - 0.00000048 * T * T2
    L0 = 280.46645 + 36000.76983 * T + 0.0003032 * T2
    DL = (1.914600 - 0.004817 * T - 0.000014 * T2) * math.sin(dr * M)
    DL += (0.019993 - 0.000101 * T) * math.sin(dr * 2 * M) + 0.000290 * math.sin(dr * 3 * M)
    L = (L0 + DL) * dr
    L -= math.pi * 2 * (math.floor(L / (math.pi * 2)))
    return math.floor(L / math.pi * 6)


def _get_lunar_month_11(yy, tz=7.0):
    off = _jd_from_date(31, 12, yy) - 2415021.0
    k = math.floor(off / 29.530588853)
    nm = _new_moon(k)
    sun_long = _sun_longitude(math.floor(nm + 0.5 + tz / 24.0) - 0.5 - tz / 24.0)
    if sun_long >= 9:
        nm = _new_moon(k - 1)
    return math.floor(nm + 0.5 + tz / 24.0)


def _get_leap_month_offset(a11, tz=7.0):
    k = math.floor((a11 - 2415021.076998695) / 29.530588853 + 0.5)
    last = 0
    i = 1
    arc = _sun_longitude(math.floor(_new_moon(k + i) + 0.5 + tz / 24.0) - 0.5 - tz / 24.0)
    while True:
        last = arc
        i += 1
        arc = _sun_longitude(math.floor(_new_moon(k + i) + 0.5 + tz / 24.0) - 0.5 - tz / 24.0)
        if not (arc != last and i < 14):
            break
    return i - 1


def solar_to_lunar(dd, mm, yy, tz=7.0):
    """Đổi ngày Dương lịch sang Âm lịch Việt Nam (UTC+7): trả về (ngày_âm, tháng_âm, năm_âm)"""
    day_number = _jd_from_date(dd, mm, yy)
    k = math.floor((day_number - 2415021.076998695) / 29.530588853)
    month_start = math.floor(_new_moon(k + 1) + 0.5 + tz / 24.0)
    if month_start > day_number:
        month_start = math.floor(_new_moon(k) + 0.5 + tz / 24.0)
    a11 = _get_lunar_month_11(yy, tz)
    b11 = a11
    if a11 >= month_start:
        lunar_year = yy
        a11 = _get_lunar_month_11(yy - 1, tz)
    else:
        lunar_year = yy + 1
        b11 = _get_lunar_month_11(yy + 1, tz)
    lunar_day = int(day_number - month_start + 1)
    diff = math.floor((month_start - a11) / 29)
    lunar_month = int(diff + 11)
    if b11 - a11 > 365:
        leap_month_diff = _get_leap_month_offset(a11, tz)
        if diff >= leap_month_diff:
            lunar_month = int(diff + 10)
    if lunar_month > 12:
        lunar_month -= 12
    if lunar_month >= 11 and diff < 4:
        lunar_year -= 1
    return lunar_day, lunar_month, int(lunar_year)


def get_current_calendar_info():
    """Trả về thông tin Giờ, Thứ, Ngày/Tháng/Năm Dương lịch và Âm lịch hiện tại"""
    now = datetime.now()
    weekday_str = WEEKDAY_VN[now.weekday()]
    l_day, l_month, l_year = solar_to_lunar(now.day, now.month, now.year)

    if now.hour < 11:
        buoi = "sáng"
    elif now.hour < 14:
        buoi = "trưa"
    elif now.hour < 18:
        buoi = "chiều"
    else:
        buoi = "tối"

    return {
        "weekday": weekday_str,
        "day": now.day,
        "month": now.month,
        "year": now.year,
        "hour": now.hour,
        "minute": now.minute,
        "buoi": buoi,
        "lunar_day": l_day,
        "lunar_month": l_month,
        "lunar_year": l_year,
        "time_speech": f"Bây giờ là {now.hour} giờ {now.minute} phút {buoi}.",
        "date_speech": (
            f"Hôm nay là {weekday_str}, ngày {now.day} tháng {now.month} năm {now.year} Dương lịch, "
            f"tức ngày {l_day} tháng {l_month} Âm lịch."
        ),
        "oled_short": f"{weekday_str} {now.day:02d}/{now.month:02d} (Am:{l_day:02d}/{l_month:02d}) {now.hour:02d}:{now.minute:02d}",
    }


# ================= 2. ĐỒNG BỘ FIREBASE CHẠY NGẦM =================
def remove_accents(input_str):
    s1 = unicodedata.normalize('NFD', input_str)
    s2 = ''.join(c for c in s1 if unicodedata.category(c) != 'Mn')
    return s2.replace('đ', 'd').replace('Đ', 'D')


def _background_sync_firebase():
    global cached_firebase_data
    last_hello = 0
    while True:
        try:
            if not is_speaking_now:
                if time.time() - last_hello > 3.5:
                    last_hello = time.time()
                    udp_sock.sendto(b"CMD:HELLO", (ESP32_IP, UDP_SPK_PORT))

                r = http_session.get(f"{FIREBASE_URL}.json", timeout=3)
                if r.status_code == 200 and r.json():
                    cached_firebase_data = r.json()
        except Exception:
            pass
        time.sleep(2.5)


def get_firebase_data():
    global cached_firebase_data
    if cached_firebase_data:
        return cached_firebase_data
    try:
        r = http_session.get(f"{FIREBASE_URL}.json", timeout=3)
        if r.status_code == 200 and r.json():
            cached_firebase_data = r.json()
            return cached_firebase_data
    except Exception:
        pass
    return {}


def update_firebase_control(payload):
    try:
        cached_firebase_data.setdefault("DieuKhien", {}).update(payload)
    except Exception:
        pass

    def _send():
        try:
            http_session.patch(f"{FIREBASE_URL}/DieuKhien.json", json=payload, timeout=3)
        except Exception:
            pass
    threading.Thread(target=_send, daemon=True).start()


# ================= 2B. HỒ SƠ TRỢ LÝ =================
DEFAULT_PROFILE = {
    "ten_tro_ly": DEFAULT_ASSISTANT_NAME,
    "ten_goi_khac": ["Mei Mei", "Mây Mây", "Mê Mê", "Mai Mai", "Mimi", "Mi Mi"],
    "goi_nguoi_dung": "bạn",
    "xung_ho": "mình",
}
profile = dict(DEFAULT_PROFILE)
conversation_until = 0.0
FILLERS_AFTER_NAME = {"oi", "a", "nay", "nhe", "ha", "ne"}


def load_profile():
    try:
        if os.path.exists(PROFILE_FILE):
            with open(PROFILE_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
            for k in DEFAULT_PROFILE:
                if k in saved:
                    profile[k] = saved[k]
    except Exception as e:
        print(f"⚠️ Không đọc được {PROFILE_FILE}: {e}")
    return profile


def save_profile():
    try:
        with open(PROFILE_FILE, "w", encoding="utf-8") as f:
            json.dump(profile, f, ensure_ascii=False, indent=2)
    except Exception as e:
        print(f"⚠️ Không lưu được {PROFILE_FILE}: {e}")


def update_profile(changes):
    changed = []
    for key in ("ten_tro_ly", "goi_nguoi_dung", "xung_ho"):
        v = str(changes.get(key) or "").strip()
        if v and len(v) <= 30 and v != profile.get(key):
            profile[key] = v
            if key == "ten_tro_ly":
                profile["ten_goi_khac"] = []
            changed.append(f"{key}={v}")
    if changed:
        save_profile()
        print(f"🏷️ Đã lưu hồ sơ trợ lý: {', '.join(changed)}")
    return changed


def _norm(s):
    s = unicodedata.normalize("NFC", s).lower()
    return remove_accents(s).replace("y", "i")


def _tokens(text):
    out = []
    for raw in unicodedata.normalize("NFC", text).split():
        out.append((raw, re.sub(r"\W", "", _norm(raw))))
    return out


def _similar(a, b):
    if a == b:
        return True
    if len(a) >= 4 and len(b) >= 4:
        return difflib.SequenceMatcher(None, a, b).ratio() >= 0.8
    return False


def match_wake_name(text):
    toks = _tokens(text)
    cores = [c for _, c in toks]
    names = [profile["ten_tro_ly"]] + list(profile.get("ten_goi_khac", []))
    for name in names:
        name_toks = [c for _, c in _tokens(str(name)) if c]
        n = len(name_toks)
        if n == 0:
            continue
        for i in range(len(cores) - n + 1):
            if all(_similar(a, b) for a, b in zip(cores[i:i + n], name_toks)):
                j = i + n
                if j < len(cores) and cores[j] in FILLERS_AFTER_NAME:
                    j += 1
                rest = toks[:i] + toks[j:]
                return True, " ".join(r for r, _ in rest).strip(" ,.!?;:-")
        if n == 1 and len(name_toks[0]) >= 3:
            for i in range(len(cores) - 1):
                if cores[i] + cores[i + 1] == name_toks[0]:
                    j = i + 2
                    if j < len(cores) and cores[j] in FILLERS_AFTER_NAME:
                        j += 1
                    rest = toks[:i] + toks[j:]
                    return True, " ".join(r for r, _ in rest).strip(" ,.!?;:-")
    return False, text.strip()


def open_conversation_window():
    global conversation_until
    conversation_until = time.time() + CONVERSATION_WINDOW_SEC


def close_conversation_window():
    global conversation_until
    conversation_until = 0.0


def classify_utterance(text):
    called, cleaned = match_wake_name(text)
    if called:
        return ("chat", cleaned) if cleaned else ("name_only", "")
    if not WAKE_NAME_REQUIRED or time.time() < conversation_until:
        return "chat", text
    if not FAST_COMMANDS_NEED_NAME:
        return "fast_only", text
    return "ignore", text


load_profile()


# ================= 3. TỔNG HỢP GIỌNG NÓI & TÌM PHÁT NHẠC THEO YÊU CẦU =================
def clean_tts_text(text):
    text = text.replace("*", " ").replace("#", " ").replace("\n", " ").replace("\r", " ")
    return " ".join(text.split()).strip()


def _mp3_to_pcm(source):
    audio = AudioSegment.from_file(source, format="mp3")
    audio = audio.set_frame_rate(16000).set_channels(1).set_sample_width(2)
    return audio.raw_data


def text_to_pcm_bytes(text, temp_file=None, reuse_existing=False):
    text = clean_tts_text(text)
    if not text:
        return b""

    if temp_file is None:
        for attempt in range(2):
            try:
                buf = io.BytesIO()
                gTTS(text=text, lang="vi", slow=False).write_to_fp(buf)
                buf.seek(0)
                if buf.getbuffer().nbytes > 0:
                    return _mp3_to_pcm(buf)
            except Exception as e:
                print(f"⚠️ [Thử lại gTTS lần {attempt + 1}]: {e}")
                time.sleep(0.2)
        return b""

    if reuse_existing and os.path.exists(temp_file) and os.path.getsize(temp_file) > 0:
        try:
            return _mp3_to_pcm(temp_file)
        except Exception:
            pass

    if os.path.exists(temp_file):
        try:
            os.remove(temp_file)
        except OSError:
            pass

    ok = False
    for attempt in range(2):
        try:
            gTTS(text=text, lang="vi", slow=False).save(temp_file)
            if os.path.exists(temp_file) and os.path.getsize(temp_file) > 0:
                ok = True
                break
        except Exception as e:
            print(f"⚠️ [Thử lại gTTS lần {attempt + 1}]: {e}")
            time.sleep(0.2)

    if not ok:
        return b""

    try:
        return _mp3_to_pcm(temp_file)
    except Exception as e:
        print(f"❌ [Lỗi giải mã MP3]: {e}")
        return b""


def stop_current_playback():
    global stop_playback_flag, current_ffmpeg_proc
    stop_playback_flag = True
    if current_ffmpeg_proc is not None:
        try:
            current_ffmpeg_proc.kill()
        except Exception:
            pass


def generate_melody_pcm():
    if os.path.exists("nhac.mp3") and os.path.getsize("nhac.mp3") > 0:
        try:
            audio = AudioSegment.from_file("nhac.mp3", format="mp3")
            audio = audio.set_frame_rate(16000).set_channels(1).set_sample_width(2)
            return audio.raw_data
        except Exception as e:
            print(f"⚠️ Lỗi đọc nhac.mp3: {e}")

    sample_rate = 16000
    base_notes = [
        (523.25, 0.25), (523.25, 0.25), (783.99, 0.25), (783.99, 0.25),
        (880.00, 0.25), (880.00, 0.25), (783.99, 0.45),
        (698.46, 0.25), (698.46, 0.25), (659.25, 0.25), (659.25, 0.25),
        (587.33, 0.25), (587.33, 0.25), (523.25, 0.45),
    ]
    pcm = bytearray()
    for freq, dur in base_notes * 2:
        n_samples = int(sample_rate * dur)
        for i in range(n_samples):
            env = min(1.0, i / 200.0, (n_samples - i) / 400.0)
            val = int(math.sin(2.0 * math.pi * freq * i / sample_rate) * 11000 * env)
            pcm.extend(struct.pack("<h", val))
        pcm.extend(b"\x00\x00" * int(sample_rate * 0.03))
    return bytes(pcm)


def play_song_by_name(song_query, target_ip=ESP32_IP, announce=True):
    global is_speaking_now, stop_playback_flag, current_ffmpeg_proc

    song_query = (song_query or "").strip()
    if not song_query or song_query.lower() in ["nhạc", "bài nhạc", "bài hát", "true"]:
        if os.path.exists("nhac.mp3") and os.path.getsize("nhac.mp3") > 0:
            if announce:
                play_cached_phrase("phat_nhac", target_ip)
            update_firebase_control({"ai_tra_loi": "Dang phat nhac.mp3", "trang_oled": 4})
            stream_pcm_to_esp32(generate_melody_pcm(), target_ip)
            return
        else:
            song_query = "nhạc trẻ Việt Nam hot nhất hiện nay"

    try:
        import yt_dlp
    except ImportError:
        print("⚠️ Bạn chưa cài thư viện yt-dlp! Hãy chạy lệnh: pip install -U yt-dlp")
        speak("Bạn hãy cài thêm thư viện yt dlp trên máy tính để mình tìm nhạc trên YouTube nhé.", target_ip)
        return

    search_box = {"url": None, "title": song_query, "error": None}

    def _search_youtube():
        ydl_opts = {
            "format": "bestaudio[ext=m4a]/bestaudio/best",
            "noplaylist": True,
            "quiet": True,
            "no_warnings": True,
            "default_search": "ytsearch1",
        }
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(f"ytsearch1:{song_query}", download=False)
                if "entries" in info and info["entries"]:
                    info = info["entries"][0]
                search_box["url"] = info.get("url")
                search_box["title"] = info.get("title") or song_query
        except Exception as e:
            search_box["error"] = str(e)

    print(f"🔎 [YouTube] Đang tìm bài hát: \"{song_query}\"...")
    search_thread = threading.Thread(target=_search_youtube, daemon=True)
    search_thread.start()

    if announce:
        intro_msg = f"Đang mở bài {song_query} cho bạn."
        print(f"🤖 [AI]: {intro_msg}")
        speak(intro_msg, target_ip)

    search_thread.join(timeout=12.0)

    stream_url = search_box.get("url")
    title = search_box.get("title", song_query)

    if not stream_url:
        print(f"❌ Không tìm được luồng nhạc cho '{song_query}': {search_box.get('error')}")
        speak(f"Xin lỗi, mình chưa tìm thấy bài {song_query}.", target_ip)
        return

    oled_title = remove_accents(f"Nhac: {title}")[:40]
    update_firebase_control({"ai_tra_loi": oled_title, "trang_oled": 4})

    print(f"🎵 [ĐANG PHÁT]: {title}")
    print("   👉 (Nhấn phím [Enter] hoặc gõ 'tắt nhạc' trên Terminal để dừng bài hát bất cứ lúc nào)")

    ffmpeg_cmd = [
        FFMPEG_EXE,
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_delay_max", "5",
        "-i", stream_url,
        "-vn",
        "-f", "s16le",
        "-acodec", "pcm_s16le",
        "-ar", "16000",
        "-ac", "1",
        "-loglevel", "quiet",
        "pipe:1",
    ]

    is_speaking_now = True
    stop_playback_flag = False
    try:
        current_ffmpeg_proc = subprocess.Popen(
            ffmpeg_cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=65536
        )

        chunk_size = 512
        chunk_duration = chunk_size / (16000.0 * 2.0)
        prebuffer_packets = 10
        start_clock = time.perf_counter()
        packet_idx = 0

        while not stop_playback_flag:
            chunk = current_ffmpeg_proc.stdout.read(chunk_size)
            if not chunk:
                break

            udp_sock.sendto(chunk, (target_ip, UDP_SPK_PORT))

            if packet_idx >= prebuffer_packets:
                expected_time = start_clock + (packet_idx - prebuffer_packets + 1) * chunk_duration
                sleep_time = expected_time - time.perf_counter()
                if sleep_time > 0:
                    time.sleep(sleep_time)
            else:
                time.sleep(0.001)
                start_clock = time.perf_counter()

            packet_idx += 1

        if stop_playback_flag:
            print("⏹️ Đã dừng phát nhạc!")
        else:
            print("🟢 Đã phát hết bài nhạc!")

    except Exception as e:
        print(f"⚠️ [Lỗi phát nhạc YouTube]: {e}")
    finally:
        if current_ffmpeg_proc is not None:
            try:
                current_ffmpeg_proc.kill()
            except Exception:
                pass
            current_ffmpeg_proc = None
        _release_speaker()
        update_firebase_control({"ai_tra_loi": "San sang lang nghe!", "trang_oled": 4})


def _release_speaker():
    global is_speaking_now
    time.sleep(0.3)
    flush_udp_buffer()
    is_speaking_now = False


def stream_pcm_to_esp32(raw_pcm, target_ip=ESP32_IP, hold=False):
    global is_speaking_now, stop_playback_flag
    if not raw_pcm:
        return

    is_speaking_now = True
    stop_playback_flag = False
    try:
        chunk_size = 512
        chunk_duration = chunk_size / (16000.0 * 2.0)

        prebuffer_packets = 8
        start_clock = time.perf_counter()

        packet_idx = 0
        for i in range(0, len(raw_pcm), chunk_size):
            if stop_playback_flag:
                print("⏹️ Đã dừng phát âm thanh!")
                break

            chunk = raw_pcm[i:i + chunk_size]
            udp_sock.sendto(chunk, (target_ip, UDP_SPK_PORT))

            if packet_idx >= prebuffer_packets:
                expected_time = start_clock + (packet_idx - prebuffer_packets + 1) * chunk_duration
                sleep_time = expected_time - time.perf_counter()
                if sleep_time > 0:
                    time.sleep(sleep_time)
            else:
                time.sleep(0.001)
                start_clock = time.perf_counter()

            packet_idx += 1
    finally:
        if not hold:
            _release_speaker()


def split_for_tts(text, min_len=25):
    parts = re.split(r'(?<=[.!?…])\s+', clean_tts_text(text))
    out, buf = [], ""
    for p in parts:
        buf = (buf + " " + p).strip()
        if len(buf) >= min_len:
            out.append(buf)
            buf = ""
    if buf:
        if out and len(buf) < 12:
            out[-1] += " " + buf
        else:
            out.append(buf)
    return out


def speak(text, target_ip=ESP32_IP):
    global is_speaking_now
    chunks = split_for_tts(text)
    if not chunks:
        return

    q = queue.Queue(maxsize=2)

    def _producer():
        for c in chunks:
            q.put(text_to_pcm_bytes(c))
        q.put(None)

    threading.Thread(target=_producer, daemon=True).start()

    is_speaking_now = True
    try:
        while True:
            pcm = q.get()
            if pcm is None or stop_playback_flag:
                break
            stream_pcm_to_esp32(pcm, target_ip, hold=True)
    finally:
        _release_speaker()


def preload_instant_ack_phrases():
    phrases = {
        "welcome": WELCOME_TEXT,
        "phong1": "Đang kiểm tra dữ liệu phòng 1.",
        "phong2": "Đang kiểm tra dữ liệu phòng 2.",
        "phong3": "Đang kiểm tra dữ liệu phòng 3.",
        "thoitiet": "Đang kiểm tra thời tiết hôm nay.",
        "bat_den": "Đã bật đèn.",
        "tat_den": "Đã tắt đèn.",
        "bat_quat": "Đã bật quạt.",
        "tat_quat": "Đã tắt quạt.",
        "thu_do": "Đã thu quần áo.",
        "phoi_do": "Đã phơi quần áo.",
        "tu_dong": "Đã bật chế độ tự động.",
        "phat_nhac": "Đang phát bài nhạc cho bạn.",
        "thinking1": "Ừm, để mình xem nhé.",
        "thinking2": "Chờ mình một chút nhé.",
    }
    print("⏳ Đang nạp bộ nhớ đệm các câu ngắn...")
    os.makedirs("tts_cache", exist_ok=True)
    for key, text in phrases.items():
        # Cất toàn bộ file âm thanh vào trong thư mục tts_cache/
        pcm = text_to_pcm_bytes(text, temp_file=os.path.join("tts_cache", f"cache_short_{key}.mp3"), reuse_existing=True)
        if pcm:
            ack_pcm_cache[key] = (text, pcm)
    print("✅ Đã nạp xong bộ nhớ đệm!")


def play_cached_phrase(key, target_ip=ESP32_IP):
    if key in ack_pcm_cache:
        text, pcm = ack_pcm_cache[key]
        print(f"🤖 [AI Phản hồi ngay]: {text}")
        stream_pcm_to_esp32(pcm, target_ip)


def play_welcome_greeting(target_ip=ESP32_IP):
    global last_boot_greet_time
    if time.time() - last_boot_greet_time < 5.0:
        return
    last_boot_greet_time = time.time()

    play_cached_phrase("welcome", target_ip)
    update_firebase_control({
        "bat_mic_inmp441": True,
        "ai_tra_loi": "Chao mung Nha Thong Minh",
        "trang_oled": 4
    })


# ================= 4A. BỘ NÃO AI (CÓ TÍCH HỢP LỊCH VẠN NIÊN & ĐỒNG HỒ THỜI GIAN THỰC) =================
AI_SCHEMA_PROMPT = """
Bạn PHẢI trả về DUY NHẤT một đối tượng JSON hợp lệ (không markdown, không giải thích thêm) theo mẫu:
{"reply": "câu trả lời sẽ được đọc thành tiếng",
 "den": true | false | null,
 "quat": true | false | null,
 "gian_phoi": "thu" | "phoi" | "tu_dong" | null,
 "nhac": null | "tên bài hát hoặc ca sĩ cần mở",
 "ho_so": null | {"ten_tro_ly": "...", "goi_nguoi_dung": "...", "xung_ho": "..."},
 "ket_thuc": true | false}

Quy tắc:
- "reply": luôn có. Nói tự nhiên như người thật, thân mật, ngắn gọn 1 đến 3 câu. Không dùng markdown, dấu sao.
- Khi người dùng hỏi về thứ, ngày, tháng, năm, giờ giấc, âm lịch hay tính ngày lễ/cuối tuần: dùng chính xác THỜI GIAN & LỊCH HIỆN TẠI được cung cấp bên trên.
- "den": true = bật đèn, false = tắt đèn, null = không đổi.
- "quat": true = bật quạt, false = tắt quạt, null = không đổi.
- "gian_phoi": "thu" = thu quần áo, "phoi" = phơi quần áo, "tu_dong" = bật tự động, null = không đổi.
- "nhac": Nếu người dùng yêu cầu mở/phát/bật một bài hát hoặc ca sĩ cụ thể, điền tên bài hát/ca sĩ vào "nhac". Nếu không thì để null.
"""


def build_system_prompt(data):
    p1 = data.get("Phong1", {}) or {}
    p2 = data.get("Phong2", {}) or {}
    p3 = data.get("Phong3", {}) or {}
    nt = data.get("NgoaiTroi", {}) or {}
    dk = data.get("DieuKhien", {}) or {}
    cal = get_current_calendar_info()

    def onoff(v):
        return "đang bật" if v else "đang tắt"

    state = (
        "THỜI GIAN & LỊCH HIỆN TẠI:\n"
        f"- Giờ hiện tại: {cal['hour']} giờ {cal['minute']} phút ({cal['buoi']}).\n"
        f"- Dương lịch: {cal['weekday']}, ngày {cal['day']} tháng {cal['month']} năm {cal['year']}.\n"
        f"- Âm lịch Việt Nam: ngày {cal['lunar_day']} tháng {cal['lunar_month']} năm {cal['lunar_year']}.\n\n"
        "TRẠNG THÁI NHÀ HIỆN TẠI:\n"
        f"- Phòng 1: {p1.get('nhiet_do', '?')} độ C, độ ẩm {p1.get('do_am', '?')}%.\n"
        f"- Phòng 2: {p2.get('nhiet_do', '?')} độ C, độ ẩm {p2.get('do_am', '?')}%, "
        f"{'CÓ CHÁY' if p2.get('co_chay') else 'an toàn'}.\n"
        f"- Phòng 3: {p3.get('nhiet_do', '?')} độ C, độ ẩm {p3.get('do_am', '?')}%, "
        f"{'CÓ RÒ KHÍ GA' if p3.get('ro_ri_gas') else 'an toàn'}.\n"
        f"- Ngoài trời: {'đang mưa' if nt.get('co_mua') else 'không mưa'}, "
        f"giàn phơi: {nt.get('trang_thai_gian_phoi', 'đang phơi')}.\n"
        f"- Đèn {onoff(dk.get('trang_thai_den'))}, quạt {onoff(dk.get('trang_thai_quat'))}.\n"
    )
    persona = (
        f"Tên của bạn là \"{profile['ten_tro_ly']}\". Bạn là người bạn thân thiết trong ngôi nhà thông minh. "
        f"Tự xưng là \"{profile['xung_ho']}\" và gọi người dùng là \"{profile['goi_nguoi_dung']}\". "
        "Nói chuyện vui vẻ, tự nhiên, xem được lịch vạn niên, trả lời mọi câu hỏi đời sống, mở được nhạc trên YouTube và điều khiển thiết bị trong nhà.\n\n"
    )
    return persona + state + AI_SCHEMA_PROMPT


def _post_gemini_request(api_key, model_name, body, timeout_sec=AI_TIMEOUT_SEC):
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"
    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
    return http_session.post(url, headers=headers, params={"key": api_key}, json=body, timeout=timeout_sec)


def _discover_available_flash_models(api_key):
    try:
        url = "https://generativelanguage.googleapis.com/v1beta/models"
        r = http_session.get(url, params={"key": api_key}, headers={"x-goog-api-key": api_key}, timeout=6)
        if r.status_code == 200:
            models = r.json().get("models", [])
            flash_models = []
            for m in models:
                name = m.get("name", "").replace("models/", "")
                methods = m.get("supportedGenerationMethods", [])
                if "generateContent" in methods and "gemini" in name and "tts" not in name and "image" not in name:
                    flash_models.append(name)
            flash_models.sort(key=lambda x: (0 if "lite" in x else (1 if "2.0" in x else (2 if "flash" in x else 3))))
            return flash_models
    except Exception:
        pass
    return []


def _call_gemini(system_prompt, msgs):
    global GEMINI_MODEL, GEMINI_API_KEY
    keys = [k for k in [GEMINI_API_KEY, FALLBACK_GEMINI_KEY] if k]
    if not keys:
        return None

    models_to_try = [GEMINI_MODEL] + [m for m in GEMINI_MODEL_CANDIDATES if m != GEMINI_MODEL]

    for api_key in keys:
        idx = 0
        while idx < len(models_to_try):
            model_name = models_to_try[idx]
            idx += 1

            gen_cfg = {
                "temperature": 0.7,
                "maxOutputTokens": 250,
                "responseMimeType": "application/json",
            }
            if any(v in model_name for v in ("2.5", "3.0", "3-")) and "pro" not in model_name:
                gen_cfg["thinkingConfig"] = {"thinkingBudget": 0}

            body = {
                "systemInstruction": {"parts": [{"text": system_prompt}]},
                "contents": [{"role": r, "parts": [{"text": t}]} for r, t in msgs],
                "generationConfig": gen_cfg,
            }
            try:
                r = _post_gemini_request(api_key, model_name, body, timeout_sec=10)
                if r.status_code == 400 and "thinkingConfig" in r.text:
                    gen_cfg.pop("thinkingConfig", None)
                    r = _post_gemini_request(api_key, model_name, body, timeout_sec=12)

                if r.status_code == 200:
                    if GEMINI_MODEL != model_name:
                        print(f"✅ [AI] Đã khóa cố định model tốc độ cao: {model_name}")
                        GEMINI_MODEL = model_name
                    if GEMINI_API_KEY != api_key:
                        GEMINI_API_KEY = api_key
                    return r.json()["candidates"][0]["content"]["parts"][0]["text"]

                err_text = r.text
                suggested = re.findall(r"models/(gemini-[a-zA-Z0-9\.\-]+)", err_text)
                for s_model in suggested:
                    if s_model != model_name and s_model not in models_to_try:
                        models_to_try.insert(idx, s_model)

                if r.status_code in (400, 404) and idx == 1:
                    for d_model in _discover_available_flash_models(api_key):
                        if d_model not in models_to_try:
                            models_to_try.append(d_model)

            except Exception as e:
                print(f"⚠️ [Model {model_name} phản hồi chậm, đang chuyển model...]: {e}")
                continue

    return None


def _call_pollinations(system_prompt, msgs):
    messages = [{"role": "system", "content": system_prompt}]
    for r, t in msgs:
        messages.append({"role": "assistant" if r == "model" else "user", "content": t})
    try:
        r = http_session.post(
            "https://text.pollinations.ai/openai",
            json={"model": "openai", "messages": messages, "temperature": 0.7},
            timeout=12,
        )
        if r.status_code == 200:
            return r.json()["choices"][0]["message"]["content"]
    except Exception:
        pass
    return None


def parse_ai_json(raw):
    text = re.sub(r"```(?:json)?", "", raw).strip()
    m = re.search(r"\{.*\}", text, re.S)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict) and str(obj.get("reply", "")).strip():
                return obj
        except json.JSONDecodeError:
            pass
    plain = clean_tts_text(text)
    return {"reply": plain} if plain else None


def ask_ai(user_text, data):
    system_prompt = build_system_prompt(data)
    msgs = list(chat_history) + [("user", user_text)]
    raw = _call_gemini(system_prompt, msgs)
    if raw is None:
        raw = _call_pollinations(system_prompt, msgs)
    if raw is None:
        return None
    return parse_ai_json(raw)


def test_ai_connection():
    global GEMINI_MODEL
    discovered = _discover_available_flash_models(GEMINI_API_KEY)
    if discovered:
        GEMINI_MODEL = discovered[0]

    system = 'Trả về duy nhất JSON: {"reply": "ok"}'
    msgs = [("user", "ping")]
    t0 = time.time()
    if _call_gemini(system, msgs) is not None:
        print(f"✅ [AI] Gemini ({GEMINI_MODEL}) hoạt động mượt - phản hồi {time.time() - t0:.2f}s")
        return
    print("⚠️ [AI] Đang dùng kèm server AI dự phòng.")


def apply_ai_actions(act, reply):
    payload = {"ai_tra_loi": remove_accents(reply)[:40], "trang_oled": 4}
    done = []

    if isinstance(act.get("den"), bool):
        payload["trang_thai_den"] = act["den"]
        done.append("đèn " + ("BẬT" if act["den"] else "TẮT"))

    if isinstance(act.get("quat"), bool):
        payload["trang_thai_quat"] = act["quat"]
        done.append("quạt " + ("BẬT" if act["quat"] else "TẮT"))

    gp = act.get("gian_phoi")
    if gp == "thu":
        payload.update({"che_do_tu_dong": False, "thu_quan_ao_thu_cong": True})
        done.append("thu quần áo")
    elif gp == "phoi":
        payload.update({"che_do_tu_dong": False, "thu_quan_ao_thu_cong": False})
        done.append("phơi quần áo")
    elif gp == "tu_dong":
        payload["che_do_tu_dong"] = True
        done.append("chế độ tự động")

    hs = act.get("ho_so")
    if isinstance(hs, dict):
        changed = update_profile(hs)
        if changed:
            done.append("hồ sơ: " + ", ".join(changed))

    update_firebase_control(payload)
    return done


def handle_ai_conversation(user_text, target_ip):
    data = get_firebase_data()
    box = {}

    def _work():
        box["r"] = ask_ai(user_text, data)

    print("🧠 [Đang suy nghĩ]...")
    t = threading.Thread(target=_work, daemon=True)
    t.start()
    t.join(THINKING_FILLER_AFTER)
    if t.is_alive():
        play_cached_phrase(random.choice(["thinking1", "thinking2"]), target_ip)
    t.join()

    result = box.get("r")
    if not result:
        if try_fast_command(user_text.lower().strip(), target_ip, data, strict=False):
            return
        msg = "Mạng hơi chậm một chút, bạn nói lại giúp mình nhé."
        print(f"🤖 [AI]: {msg}")
        speak(msg, target_ip)
        return

    reply = clean_tts_text(str(result.get("reply", "")))
    actions = apply_ai_actions(result, reply)
    if actions:
        print(f"🏠 [Điều khiển]: {', '.join(actions)}")

    chat_history.append(("user", user_text))
    chat_history.append(("model", reply))

    print(f"🤖 [AI]: {reply}")
    speak(reply, target_ip)

    nhac_req = result.get("nhac")
    if nhac_req:
        song_name = nhac_req if isinstance(nhac_req, str) else ""
        play_song_by_name(song_name, target_ip, announce=False)

    if result.get("ket_thuc") is True:
        close_conversation_window()
    else:
        open_conversation_window()


# ================= 4B. BẮT LỆNH LỊCH, GIỜ, NHẠC & LỆNH NGẮN TỨC THÌ =================
AI_ONLY_MARKERS = ["đừng", "không", "chưa", "tại sao", "vì sao", "làm sao", "là gì", "như thế nào"]

SONG_COMMAND_PATTERNS = [
    r"^(?:hãy\s+|làm ơn\s+|ơi\s+|cho mình\s+|cho tôi\s+)*(?:mở|phát|bật|chơi|nghe|hát)\s+(?:bài\s+hát|bài\s+nhạc|bản\s+nhạc|bài|nhạc\s+bài|ca\s+khúc)\s+(.+)$",
    r"^(?:hãy\s+|làm ơn\s+|ơi\s+|cho mình\s+|cho tôi\s+)*(?:mở|phát|bật|nghe)\s+(?:nhạc(?:\s+của)?)\s+(.+)$",
]


def extract_song_request(text):
    cleaned = text.strip(" .,!?;:")
    lower = cleaned.lower()
    if any(neg in lower for neg in ["đừng", "tắt nhạc", "dừng nhạc", "ngừng nhạc", "không mở"]):
        return None

    for pat in SONG_COMMAND_PATTERNS:
        m = re.match(pat, cleaned, flags=re.IGNORECASE)
        if m:
            song = m.group(1).strip()
            song = re.sub(
                r"\s+(?:cho\s+mình|cho\s+tôi|giúp\s+mình|giúp\s+tôi|nghe\s+đi|lên\s+đi|nhé|nha|với|đi)$",
                "",
                song,
                flags=re.IGNORECASE
            ).strip()
            if song:
                return song
    return None


def try_fast_command(cmd, target_ip, data, strict=True, original_text=""):
    # 1. ƯU TIÊN SỐ 1: Kiểm tra yêu cầu mở bài hát theo tên
    song_query = extract_song_request(original_text or cmd)
    if song_query:
        play_song_by_name(song_query, target_ip, announce=True)
        return True

    # 2. ƯU TIÊN SỐ 2: Hỏi Thứ, Ngày, Tháng, Năm, Âm lịch & Giờ hiện tại
    # (Chỉ bắt nhanh khi hỏi hôm nay/hiện tại, nếu hỏi "ngày mai/hôm qua/tuần sau" thì nhường cho Gemini AI tính)
    if not any(other_day in cmd for other_day in ["ngày mai", "hôm qua", "tuần sau", "tuần trước", "năm sau", "bao nhiêu ngày nữa"]):
        cal = get_current_calendar_info()

        # Hỏi cả ngày lẫn giờ hoặc hỏi lịch chung
        is_asking_date = any(k in cmd for k in [
            "thứ mấy", "ngày mấy", "ngày bao nhiêu", "tháng mấy", "năm bao nhiêu",
            "lịch hôm nay", "xem lịch", "âm lịch", "mùng mấy", "hôm nay là ngày"
        ])
        is_asking_time = any(k in cmd for k in ["mấy giờ", "bây giờ là", "giờ hiện tại"])

        if is_asking_date and is_asking_time:
            reply = f"{cal['time_speech']} {cal['date_speech']}"
            print(f"📅 [Lịch & Giờ]: {reply}")
            update_firebase_control({"ai_tra_loi": remove_accents(cal["oled_short"])[:40], "trang_oled": 4})
            speak(reply, target_ip)
            return True

        if is_asking_date:
            reply = cal["date_speech"]
            print(f"📅 [Lịch Vạn Niên]: {reply}")
            update_firebase_control({"ai_tra_loi": remove_accents(cal["oled_short"])[:40], "trang_oled": 4})
            speak(reply, target_ip)
            return True

        if is_asking_time:
            reply = f"{cal['time_speech']} Hôm nay là {cal['weekday']}, ngày {cal['day']} tháng {cal['month']}."
            print(f"⏰ [Đồng hồ]: {reply}")
            update_firebase_control({"ai_tra_loi": remove_accents(cal["oled_short"])[:40], "trang_oled": 4})
            speak(reply, target_ip)
            return True

    if strict:
        if len(cmd.split()) > FAST_MAX_WORDS:
            return False
        if any(m in cmd for m in AI_ONLY_MARKERS):
            return False
        if "đèn" in cmd and "quạt" in cmd:
            return False

    p1 = data.get("Phong1", {})
    p2 = data.get("Phong2", {})
    p3 = data.get("Phong3", {})
    nt = data.get("NgoaiTroi", {})

    if "bật đèn" in cmd or "mở đèn" in cmd:
        play_cached_phrase("bat_den", target_ip)
        update_firebase_control({"trang_thai_den": True, "ai_tra_loi": "Da bat den", "trang_oled": 4})
        return True

    if "tắt đèn" in cmd:
        play_cached_phrase("tat_den", target_ip)
        update_firebase_control({"trang_thai_den": False, "ai_tra_loi": "Da tat den", "trang_oled": 4})
        return True

    if "bật quạt" in cmd or "mở quạt" in cmd:
        play_cached_phrase("bat_quat", target_ip)
        update_firebase_control({"trang_thai_quat": True, "ai_tra_loi": "Da bat quat", "trang_oled": 4})
        return True

    if "tắt quạt" in cmd:
        play_cached_phrase("tat_quat", target_ip)
        update_firebase_control({"trang_thai_quat": False, "ai_tra_loi": "Da tat quat", "trang_oled": 4})
        return True

    if any(k in cmd for k in ["thu quần áo", "cất quần áo", "thu đồ"]):
        update_firebase_control({"che_do_tu_dong": False, "thu_quan_ao_thu_cong": True, "ai_tra_loi": "Da thu quan ao", "trang_oled": 3})
        play_cached_phrase("thu_do", target_ip)
        return True

    if any(k in cmd for k in ["phơi quần áo", "phơi đồ", "mở giàn phơi"]):
        update_firebase_control({"che_do_tu_dong": False, "thu_quan_ao_thu_cong": False, "ai_tra_loi": "Da phoi quan ao", "trang_oled": 3})
        play_cached_phrase("phoi_do", target_ip)
        return True

    if "tự động" in cmd or re.search(r"\bauto\b", cmd):
        play_cached_phrase("tu_dong", target_ip)
        update_firebase_control({"che_do_tu_dong": True, "ai_tra_loi": "Che do tu dong", "trang_oled": 3})
        return True

    if any(k in cmd for k in ["phát bài nhạc", "phát nhạc", "mở nhạc", "bài nhạc"]):
        play_song_by_name("", target_ip, announce=True)
        return True

    ack_key = None
    final_reply = ""
    target_page = 4
    if "phòng 1" in cmd or "phòng một" in cmd or cmd == "1":
        ack_key = "phong1"
        target_page = 0
        final_reply = f"Phòng 1 nhiệt độ {p1.get('nhiet_do', 0)} độ, độ ẩm {p1.get('do_am', 0)} phần trăm."

    elif "phòng 2" in cmd or "phòng hai" in cmd or "cháy" in cmd or cmd == "2":
        ack_key = "phong2"
        target_page = 1
        chay_str = "Cảnh báo có cháy!" if p2.get("co_chay") else "Báo cháy an toàn."
        final_reply = f"Phòng 2 nhiệt độ {p2.get('nhiet_do', 0)} độ, độ ẩm {p2.get('do_am', 0)} phần trăm. {chay_str}"

    elif "phòng 3" in cmd or "phòng ba" in cmd or re.search(r"\bga\b", cmd) or cmd == "3":
        ack_key = "phong3"
        target_page = 2
        gas_str = "Cảnh báo rò khí ga!" if p3.get("ro_ri_gas") else "Khí ga an toàn."
        final_reply = f"Phòng 3 nhiệt độ {p3.get('nhiet_do', 0)} độ, độ ẩm {p3.get('do_am', 0)} phần trăm. {gas_str}"

    elif any(k in cmd for k in ["thời tiết", "trời mưa", "có mưa"]):
        ack_key = "thoitiet"
        target_page = 3
        mua_str = "đang có mưa" if nt.get("co_mua") else "tạnh ráo, không mưa"
        nhiet_tb = round((p1.get('nhiet_do', 25) + p2.get('nhiet_do', 25) + p3.get('nhiet_do', 25)) / 3, 1)
        final_reply = f"Thời tiết hôm nay {mua_str}, nhiệt độ khoảng {nhiet_tb} độ, {nt.get('trang_thai_gian_phoi', 'đang phơi đồ')}."

    if not ack_key:
        return False

    if ack_key in ack_pcm_cache:
        ack_text, ack_pcm = ack_pcm_cache[ack_key]
        print(f"🤖 [AI Nhịp 1]: {ack_text}")

        result_box = {}

        def _synth_step2():
            result_box["pcm"] = text_to_pcm_bytes(final_reply)

        synth_thread = threading.Thread(target=_synth_step2)
        synth_thread.start()
        stream_pcm_to_esp32(ack_pcm, target_ip)
        synth_thread.join()
        print(f"🤖 [AI Nhịp 2]: {final_reply}")
        stream_pcm_to_esp32(result_box.get("pcm", b""), target_ip)
    else:
        print(f"🤖 [AI Trả lời]: {final_reply}")
        speak(final_reply, target_ip)

    update_firebase_control({"ai_tra_loi": remove_accents(final_reply)[:40], "trang_oled": target_page})
    return True


def handle_conversation_command(user_text, target_ip=ESP32_IP, allow_ai=True):
    cmd = user_text.lower().strip()
    data = get_firebase_data()

    if try_fast_command(cmd, target_ip, data, strict=True, original_text=user_text):
        if allow_ai:
            open_conversation_window()
        return True

    if not allow_ai:
        return False

    handle_ai_conversation(user_text, target_ip)
    return True


# ================= 5. XỬ LÝ ÂM THANH & NHẬN DIỆN GIỌNG NÓI =================
BYTES_PER_SEC = 16000 * 2.0


def _to_samples(pcm_bytes):
    if len(pcm_bytes) % 2:
        pcm_bytes = pcm_bytes[:-1]
    s = array('h')
    s.frombytes(pcm_bytes)
    return s


def chunk_rms(pcm_chunk):
    s = _to_samples(pcm_chunk)
    n = len(s)
    if n < 2:
        return 0.0
    mean = sum(s) / n
    return math.sqrt(sum((x - mean) ** 2 for x in s) / n)


def highpass(samples, fc=100.0, rate=16000):
    rc = 1.0 / (2.0 * math.pi * fc)
    a = rc / (rc + 1.0 / rate)
    out = array('h')
    prev_x = float(samples[0]) if len(samples) else 0.0
    prev_y = 0.0
    for x in samples:
        y = a * (prev_y + x - prev_x)
        prev_x = x
        prev_y = y
        out.append(max(-32768, min(32767, int(y))))
    return out


def preprocess_pcm(pcm_bytes):
    samples = _to_samples(pcm_bytes)
    stats = {"gain": 1.0, "rms": 0, "dur": len(samples) / 16000.0}
    if len(samples) < 3200:
        return samples.tobytes(), stats

    samples = highpass(samples)

    frame = 320
    n_frames = len(samples) // frame
    rms_list = []
    for i in range(n_frames):
        seg = samples[i * frame:(i + 1) * frame]
        rms_list.append(math.sqrt(sum(x * x for x in seg) / frame))

    peak_rms = max(rms_list) if rms_list else 0
    if peak_rms < 1:
        return samples.tobytes(), stats

    thr = max(peak_rms * 0.12, 50)
    active = [i for i, r in enumerate(rms_list) if r >= thr]
    if not active:
        return samples.tobytes(), stats

    pad = 16
    start = max(0, active[0] - pad)
    end = min(n_frames, active[-1] + 1 + pad)
    samples = samples[start * frame:end * frame]

    voiced_rms = math.sqrt(sum(rms_list[i] ** 2 for i in active) / len(active))
    gain = max(0.8, min(NORMALIZE_MAX_GAIN, NORMALIZE_TARGET_RMS / max(voiced_rms, 1.0)))
    peak = max(max(samples), -min(samples))
    if peak * gain > 30000:
        gain = 30000.0 / peak

    out = array('h', (int(x * gain) for x in samples))
    stats.update({"gain": gain, "rms": int(voiced_rms), "dur": len(out) / 16000.0})
    return out.tobytes(), stats


def pcm_to_wav_bytes(pcm_bytes):
    wav_buffer = io.BytesIO()
    with wave.open(wav_buffer, 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(pcm_bytes)
    return wav_buffer.getvalue()


def save_debug_audio(raw_pcm, clean_pcm):
    try:
        os.makedirs(DEBUG_AUDIO_DIR, exist_ok=True)
        stamp = datetime.now().strftime("%H%M%S_%f")[:10]
        with open(os.path.join(DEBUG_AUDIO_DIR, f"{stamp}_raw.wav"), "wb") as f:
            f.write(pcm_to_wav_bytes(raw_pcm))
        with open(os.path.join(DEBUG_AUDIO_DIR, f"{stamp}_clean.wav"), "wb") as f:
            f.write(pcm_to_wav_bytes(clean_pcm))
        files = sorted(os.listdir(DEBUG_AUDIO_DIR))
        for old in files[:-DEBUG_KEEP_FILES]:
            os.remove(os.path.join(DEBUG_AUDIO_DIR, old))
    except Exception:
        pass


def _transcribe_google(wav_bytes):
    with sr.AudioFile(io.BytesIO(wav_bytes)) as source:
        audio_data = recognizer.record(source)
    try:
        return recognizer.recognize_google(audio_data, language="vi-VN")
    except sr.UnknownValueError:
        return None
    except Exception as e:
        print(f"[Lỗi nhận diện Google]: {e}")
        return None


def recognize_pcm_audio(pcm_bytes):
    wav = pcm_to_wav_bytes(pcm_bytes)
    return _transcribe_google(wav)


def flush_udp_buffer():
    udp_sock.setblocking(False)
    try:
        while True:
            udp_sock.recvfrom(4096)
    except (BlockingIOError, OSError):
        pass
    finally:
        udp_sock.settimeout(0.1)


class UtteranceRecorder:
    def __init__(self, noise_floor):
        self.nf = max(float(noise_floor), 20.0)
        self.pre_roll = deque(maxlen=VAD_PRE_ROLL_CHUNKS)
        self._update_thresholds()
        self.reset()

    def _update_thresholds(self):
        self.start_thr = min(2200.0, max(VAD_MIN_START_RMS, self.nf * VAD_START_FACTOR))
        self.end_thr = min(1200.0, max(VAD_MIN_END_RMS, self.nf * VAD_END_FACTOR))

    def reset(self):
        self.in_speech = False
        self.buf = bytearray()
        self.silence = 0.0
        self.voiced = 0.0
        self.loud_run = 0
        self.dots = 0
        self.pre_roll.clear()

    def feed(self, chunk):
        dur = len(chunk) / BYTES_PER_SEC
        rms = chunk_rms(chunk)

        if not self.in_speech:
            self.pre_roll.append(chunk)
            if rms < self.start_thr:
                self.nf = 0.98 * self.nf + 0.02 * rms
                self._update_thresholds()
                self.loud_run = 0
                return None
            self.loud_run += 1
            if self.loud_run >= VAD_START_CONFIRM_CHUNKS:
                self.in_speech = True
                self.buf = bytearray(b"".join(self.pre_roll))
                self.silence = 0.0
                self.voiced = dur * self.loud_run
                print(f"\n👂 [Đang nghe - RMS {int(rms)} | ngưỡng {int(self.start_thr)}]", end="", flush=True)
            return None

        self.buf.extend(chunk)
        if rms >= self.end_thr:
            self.silence = 0.0
            self.voiced += dur
            self.dots += 1
            if self.dots % 4 == 0:
                print(".", end="", flush=True)
        else:
            self.silence += dur
        return self._maybe_finish()

    def idle(self, dt):
        if self.in_speech:
            self.silence += dt
            return self._maybe_finish()
        return None

    def _maybe_finish(self):
        total = len(self.buf) / BYTES_PER_SEC
        hit_max = total >= VAD_MAX_RECORD_SEC
        if self.silence >= VAD_SILENCE_FINISH_SEC or hit_max:
            result = (bytes(self.buf), self.voiced, total, hit_max)
            self.reset()
            return result
        return None


def _process_recorded_utterance(raw_pcm, voiced, total, hit_max):
    print(" ⏹️")
    if voiced < VAD_MIN_SPEECH_SEC:
        print(f"🤏 Quá ngắn ({voiced:.2f}s) -> bỏ qua.")
        return

    udp_sock.sendto(b"CMD:BEEP", (ESP32_IP, UDP_SPK_PORT))

    raw = _to_samples(raw_pcm)
    if not raw:
        return
    raw_peak = max(max(raw), -min(raw))
    clip_pct = 100.0 * sum(1 for x in raw if abs(x) >= 32000) / len(raw)

    clean_pcm, st = preprocess_pcm(raw_pcm)
    print(f"🎚️ Ghi {total:.1f}s -> còn {st['dur']:.1f}s | RMS giọng {st['rms']} | "
          f"đỉnh {raw_peak} | khuếch đại x{st['gain']:.1f} | méo {clip_pct:.1f}%")

    if DEBUG_SAVE_AUDIO:
        save_debug_audio(raw_pcm, clean_pcm)

    text = recognize_pcm_audio(clean_pcm)
    if not text:
        print("🤔 Chưa nghe rõ. Đang tiếp tục lắng nghe...")
        return

    mode, utter = classify_utterance(text)
    name = profile["ten_tro_ly"]

    print(f"🗣️ [Bạn nói]: \"{text}\"")

    if mode == "name_only":
        msg = f"Dạ, {profile['xung_ho']} nghe đây."
        print(f"🤖 [{name}]: {msg}")
        speak(msg, ESP32_IP)
        open_conversation_window()
        return

    handle_conversation_command(utter, ESP32_IP)


# ================= 6. LUỒNG TỰ ĐỘNG NGHE LIÊN TỤC =================
def continuous_voice_listener():
    global ESP32_IP
    print("🎙️ Đang kết nối với Micro INMP441 và đo độ ồn môi trường (hãy giữ yên lặng 1 giây)...")
    udp_sock.sendto(b"CMD:HELLO", (ESP32_IP, UDP_SPK_PORT))

    noise_rms = []
    t_cal = time.time()
    while time.time() - t_cal < 1.2:
        try:
            data, addr = udp_sock.recvfrom(2048)
            ESP32_IP = addr[0]
            if data.startswith(b"CMD:BOOT"):
                continue
            noise_rms.append(chunk_rms(data))
        except socket.timeout:
            pass

    if noise_rms:
        noise_rms.sort()
        noise_floor = noise_rms[len(noise_rms) // 2]
    else:
        noise_floor = 120.0

    recorder = UtteranceRecorder(noise_floor)
    print(f"✅ Đã kết nối Mic ({ESP32_IP}) | Ồn nền RMS ≈ {int(noise_floor)} | "
          f"Ngưỡng bắt đầu nói {int(recorder.start_thr)} | Ngưỡng hết câu {int(recorder.end_thr)}")

    play_welcome_greeting(ESP32_IP)

    cal = get_current_calendar_info()
    nm = profile["ten_tro_ly"]
    print(f"\n📅 [Lịch hệ thống]: {cal['date_speech']} ({cal['time_speech']})")
    print(f"🟢 SẴN SÀNG! Trợ lý '{nm}' đang lắng nghe 24/24:")
    print("   👉 Hỏi lịch & giờ : 'Hôm nay thứ mấy?' | 'Hôm nay ngày bao nhiêu?' | 'Âm lịch hôm nay' | 'Mấy giờ rồi?'")
    print("   👉 Gọi nhạc bất kỳ: 'Mở bài Nơi này có anh' | 'Phát bài Cắt đôi nỗi sầu' | 'Mở nhạc Đen Vâu'")
    print("   👉 Lệnh nhà       : 'phòng 1' | 'phòng 2' | 'phòng 3' | 'thời tiết' | 'bật đèn' | 'bật quạt'\n")

    def _finish(result):
        _process_recorded_utterance(*result)
        flush_udp_buffer()
        recorder.reset()

    while True:
        if is_speaking_now:
            time.sleep(0.05)
            continue

        try:
            data, addr = udp_sock.recvfrom(2048)
            ESP32_IP = addr[0]

            if data.startswith(b"CMD:BOOT"):
                print(f"\n🔌 Mạch ESP32 ({ESP32_IP}) vừa bật nguồn!")
                recorder.reset()
                play_welcome_greeting(ESP32_IP)
                continue

        except socket.timeout:
            res = recorder.idle(0.1)
            if res:
                _finish(res)
            continue

        res = recorder.feed(data)
        if res:
            _finish(res)


if __name__ == "__main__":
    print("================================================================")
    print("   TRỢ LÝ AI NHÀ THÔNG MINH (LỊCH VẠN NIÊN + NHẠC YOUTUBE + AI) ")
    print("================================================================")

    threading.Thread(target=_background_sync_firebase, daemon=True).start()
    get_firebase_data()

    preload_instant_ack_phrases()
    threading.Thread(target=test_ai_connection, daemon=True).start()

    threading.Thread(target=continuous_voice_listener, daemon=True).start()

    while True:
        try:
            typed_cmd = input().strip()
            if not typed_cmd:
                if is_speaking_now:
                    stop_current_playback()
                continue
            if typed_cmd.lower() in ["tat nhac", "tắt nhạc", "dung", "dừng", "stop"]:
                stop_current_playback()
                continue
            if is_speaking_now:
                stop_current_playback()
                time.sleep(0.2)
            print(f"\n⌨️ [Bạn gõ]: \"{typed_cmd}\"")
            threading.Thread(target=handle_conversation_command, args=(typed_cmd, ESP32_IP), daemon=True).start()
        except (KeyboardInterrupt, EOFError):
            stop_current_playback()
            print("\nĐã dừng chương trình.")
            break