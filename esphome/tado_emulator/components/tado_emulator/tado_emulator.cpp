/**
 * @file tado_emulator.cpp
 * @brief Implementation of TadoEmulatorComponent ESPHome coordinator.
 */

#include "tado_emulator.h"
#include <esphome/core/log.h>
#include <cstdio>
#include <nvs_flash.h>
#include <nvs.h>
#include <esp_timer.h>

namespace esphome {
namespace tado_emulator {

static const char *const TAG = "tado_emulator";

// decrypt_ccm leaves the 2-byte Kermit trailer in place unless asked to check it.
// Drop the trailer only when it matches, so a CoAP payload is not two bytes long.
static void strip_verified_crc(const uint8_t *frame, std::vector<uint8_t> &pt) {
  if (frame == nullptr || pt.size() < 2) return;
  size_t n = pt.size() - 2;
  uint16_t expect = pt[n] | ((uint16_t) pt[n + 1] << 8);
  if (protocol::crc16_kermit(frame, pt.data(), n) == expect) {
    pt.resize(n);
  }
}

// Full hex, 24 bytes per line, so a token body is not cut at 48 bytes.
// Capture dumps carry pairing material (op key, auth/token bodies): VERBOSE only.
static void log_hex_full(const char *label, const uint8_t *data, size_t len) {
  if (data == nullptr || len == 0) {
    ESP_LOGV(TAG, "%s empty", label);
    return;
  }
  char line[80];
  for (size_t off = 0; off < len; off += 24) {
    size_t n = len - off > 24 ? 24 : len - off;
    size_t bn = 0;
    for (size_t i = 0; i < n && bn + 2 < sizeof(line); i++) {
      bn += snprintf(line + bn, sizeof(line) - bn, "%02X", data[off + i]);
    }
    ESP_LOGV(TAG, "%s +%u/%u %s", label, (unsigned) off, (unsigned) len, line);
  }
}

TadoEmulatorComponent::TadoEmulatorComponent() {
  devices_mutex_ = xSemaphoreCreateRecursiveMutex();
}

void IRAM_ATTR TadoEmulatorComponent::dio0_isr(TadoEmulatorComponent *arg) {
  if (arg && arg->radio_task_handle_) {
    BaseType_t xHigherPriorityTaskWoken = pdFALSE;
    vTaskNotifyGiveFromISR(arg->radio_task_handle_, &xHigherPriorityTaskWoken);
    portYIELD_FROM_ISR(xHigherPriorityTaskWoken);
  }
}

void TadoEmulatorComponent::radio_task_entry(void *param) {
  auto *self = static_cast<TadoEmulatorComponent *>(param);
  while (true) {
    uint32_t wait_ticks = pdMS_TO_TICKS(self->fast_fifo_drain_ ? 1 : 10);
    ulTaskNotifyTake(pdTRUE, wait_ticks > 0 ? wait_ticks : 1);
    self->radio_read_fifo();
  }
}

void TadoEmulatorComponent::processing_task_entry(void *param) {
  auto *self = static_cast<TadoEmulatorComponent *>(param);
  RxPacket pkt;
  while (true) {
    if (xQueueReceive(self->rx_queue_, &pkt, portMAX_DELAY) == pdTRUE) {
      self->process_queued_packet(pkt);
      vTaskDelay(0);
    }
  }
}

void TadoEmulatorComponent::radio_read_fifo() {
  RxPacket pkt;
  uint8_t count = 0;
  while (radio_.read_rx_packet(pkt)) {
    if (rx_queue_ != nullptr) {
      xQueueSend(rx_queue_, &pkt, 0);
    }
    if (++count >= 8) {
      taskYIELD();
      count = 0;
    }
  }
}

bool TadoEmulatorComponent::transmit_frame(const std::vector<uint8_t> &frame, uint32_t fc, bool force) {
  if (frame.empty()) return false;
  if (sniff_only_ && !force) {
    static bool logged = false;
    if (!logged) {
      logged = true;
      ESP_LOGW(TAG, "Capture listen-only: radio transmit suppressed");
    }
    return false;
  }
  uint8_t seq = (frame.size() >= 3) ? frame[2] : 0;
  if (fc > 0) {
    ESP_LOGD(TAG, "TX frame len=%d seq=%u fc=%lu [0..3]=%02X %02X %02X %02X", (int)frame.size(),
             seq, (unsigned long)fc, frame[0], frame.size() > 1 ? frame[1] : 0, frame.size() > 2 ? frame[2] : 0, frame.size() > 3 ? frame[3] : 0);
  } else {
    ESP_LOGD(TAG, "TX frame len=%d seq=%u [0..3]=%02X %02X %02X %02X", (int)frame.size(),
             seq, frame[0], frame.size() > 1 ? frame[1] : 0, frame.size() > 2 ? frame[2] : 0, frame.size() > 3 ? frame[3] : 0);
  }
  return radio_.send_frame(frame.data(), frame.size());
}

void TadoEmulatorComponent::setup() {
  ESP_LOGI(TAG, "Initializing TaNoClo Tado Device Emulator...");

  // Setup SPI and Radio Hardware
  this->spi_setup();
  radio_.set_spi_device(this);
  radio_.set_rst_pin(rst_pin_);
  radio_.set_dio0_pin(dio0_pin_);
  radio_.set_channel(channel_);
  radio_.set_fast_fifo_drain(fast_fifo_drain_);

  if (!radio_.init_radio()) {
    ESP_LOGE(TAG, "Failed to initialize SX1276 radio!");
    this->mark_failed();
    return;
  }

  // Attach DIO0 (PayloadReady) and optional DIO2 (SyncAddress) interrupts.
  // DIO2 lets the radio task start draining before the 64-byte FIFO overruns on
  // long IB frames — same wiring as tado_sniffer (TTGO LoRa32: GPIO 32).
  if (dio0_pin_ != nullptr) {
    dio0_pin_->setup();
    dio0_pin_->attach_interrupt(TadoEmulatorComponent::dio0_isr, this, gpio::INTERRUPT_RISING_EDGE);
  }
  if (dio2_pin_ != nullptr) {
    dio2_pin_->setup();
    dio2_pin_->attach_interrupt(TadoEmulatorComponent::dio0_isr, this, gpio::INTERRUPT_RISING_EDGE);
  }

  // Create Rx Queue
  rx_queue_ = xQueueCreate(16, sizeof(RxPacket));

  // Create FreeRTOS Tasks
  xTaskCreatePinnedToCore(radio_task_entry, "tado_radio_rx", 4096, this, 5, &radio_task_handle_, 0);
  xTaskCreatePinnedToCore(processing_task_entry, "tado_proc", 8192, this, 1, &processing_task_handle_, 1);

  // Load registered emulated devices from NVS
  load_from_nvs();
  for (const auto &dev : devices_) {
    // capture: true with a stored network key boots listen-only: this board
    // then never transmits, so its emulated RUs stop reporting until the key
    // is cleared ({"clear_nvs": true}) or capture is turned off.
    if (capture_ && dev.get_config().has_op_key) {
      sniff_only_ = true;
      ESP_LOGI(TAG, "Network key held by %s: transmit off, listen only", dev.get_config().serial_no.c_str());
      break;
    }
  }

  // Register Web Server REST API Handlers
  auto *ws = base_ ? base_ : web_server_base::global_web_server_base;
  if (ws != nullptr) {
    ws->init();
    ws->add_handler_without_auth(this);
    ESP_LOGI(TAG, "REST API endpoints registered on Web Server (/api/status, /api/cmd)");
  }
}

void TadoEmulatorComponent::loop() {
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
  uint32_t now_s = (uint32_t)(esp_timer_get_time() / 1000000ULL);

  // Listen-only capture: do not tick pairing/onboarding, so this board cannot
  // solicit or steal the bridge pairing window from a real room unit.
  if (!sniff_only_ && devices_mutex_ != nullptr &&
      xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(50)) == pdTRUE) {
    for (auto &dev : devices_) {
      std::vector<OutboundFrame> outbound;
      dev.tick(now_ms, now_s, outbound);
      for (const auto &frame : outbound) {
        transmit_frame(frame);
      }
    }
    xSemaphoreGiveRecursive(devices_mutex_);
  }

  // Note: now_s wraps after ~136 years. Unsigned subtraction (now_s - s_last_nvs_sync)
  // handles any 32-bit counter rollover safely.
  static uint32_t s_last_nvs_sync = 0;
  if (now_s - s_last_nvs_sync >= 300) {
    s_last_nvs_sync = now_s;
    if (!devices_.empty()) {
      save_to_nvs();
    }
  }
}

void TadoEmulatorComponent::process_queued_packet(const RxPacket &pkt) {
  if (pkt.length < 2) return;

  // Raw RX before address/decrypt filtering — proves the radio path is alive
  // even when no emulated RU matches. Raise logger to DEBUG to see these.
  ESP_LOGD(TAG, "[RX CH%u RSSI=%ddBm] len=%u [0..3]=%02X %02X %02X %02X",
           (unsigned)channel_, pkt.rssi, (unsigned)pkt.length,
           pkt.data[0],
           pkt.length > 1 ? pkt.data[1] : 0,
           pkt.length > 2 ? pkt.data[2] : 0,
           pkt.length > 3 ? pkt.data[3] : 0);

  // 1. Check for CSL Strobe Beacons
  if (protocol::is_csl_beacon(pkt.data, pkt.length)) {
    uint8_t seq;
    uint16_t pan, dst_short, cd;
    if (protocol::parse_csl_beacon(pkt.data, pkt.length, seq, pan, dst_short, cd)) {
      if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(10)) == pdTRUE) {
        for (auto &dev : devices_) {
          std::vector<OutboundFrame> outbound;
          dev.process_csl_strobe(seq, pan, dst_short, cd, outbound);
          for (const auto &frame : outbound) {
            transmit_frame(frame);
          }
        }
        xSemaphoreGiveRecursive(devices_mutex_);
      }
    }
    return;
  }

  // 2. Parse MAC Header
  ParsedMac mac;
  if (!protocol::parse_mac_header(pkt.data, pkt.length, nullptr, 0, mac)) {
    return;
  }

  // Handle MAC-level ACKs (Enhanced ACK 0xEE42 or standard ACK 0x0002)
  if (mac.is_ack) {
    if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(50)) == pdTRUE) {
      for (auto &dev : devices_) {
        const auto &cfg = dev.get_config();
        bool match = (std::memcmp(cfg.mac_addr, mac.dst_mac, 8) == 0) ||
                     (cfg.short_addr != 0 && cfg.short_addr == (mac.dst_mac[0] | ((uint16_t)mac.dst_mac[1] << 8)));
        if (mac.header_len == 3) {
          // 3-byte ACK has no addressing. Match to device whose last TX used this seq.
          match = (cfg.seq_num > 0 && mac.seq == (uint8_t)(cfg.seq_num - 1));
        }
        if (match) {
          ESP_LOGD(TAG, "RX MAC ACK seq=%u for dev=%s", mac.seq, cfg.serial_no.c_str());
          dev.handle_mac_ack(mac.seq);
        }
      }
      xSemaphoreGiveRecursive(devices_mutex_);
    }
    return;
  }

  if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(50)) == pdTRUE) {
    bool logged_broadcast = false;
    bool for_us = false;
    for (auto &dev : devices_) {
      const auto &cfg = dev.get_config();

      // Check if frame matches device destination MAC or is broadcast.
      // While soliciting, also try other data frames in case the bridge's
      // router advertisement is addressed unexpectedly. Those frames are only
      // processed if they decrypt to a router advertisement: anything else is
      // another device's traffic and must not be answered.
      bool match = mac.is_broadcast;
      bool pairing_listen = (cfg.state == STATE_PAIR_BROADCAST_RS || cfg.state == STATE_PAIR_UNICAST_RS);
      if (!match) {
        match = (std::memcmp(cfg.mac_addr, mac.dst_mac, 8) == 0) ||
                (std::memcmp(cfg.mac_addr, mac.dst_mac, 6) == 0) ||
                (cfg.short_addr != 0 && cfg.short_addr == (mac.dst_mac[0] | ((uint16_t)mac.dst_mac[1] << 8)));
      }
      bool ra_only = false;
      if (!match && pairing_listen) {
        match = true;
        ra_only = true;
      }

      if (match) {
        std::vector<uint8_t> decrypted;
        bool dec_ok = false;
        const char *used_key = nullptr;

        const uint8_t *active_key = PAIRING_KEY;
        // Try op_key first if device has operational key
        if (cfg.has_op_key && protocol::decrypt_ccm(pkt.data, pkt.length, cfg.op_key, decrypted)) {
          dec_ok = true;
          used_key = "OPERATIONAL";
          active_key = cfg.op_key;
        } else if (protocol::decrypt_ccm(pkt.data, pkt.length, PAIRING_KEY, decrypted)) {
          dec_ok = true;
          used_key = "PAIRING";
          active_key = PAIRING_KEY;
        } else if (cfg.has_factory_key && protocol::decrypt_ccm(pkt.data, pkt.length, cfg.factory_key, decrypted)) {
          dec_ok = true;
          used_key = "FACTORY";
          active_key = cfg.factory_key;
        }

        if (dec_ok) {
          strip_verified_crc(pkt.data, decrypted);
        }

        if (dec_ok && ra_only) {
          ParsedICMPv6 icmp;
          if (!protocol::parse_icmpv6(decrypted.data(), decrypted.size(), icmp) ||
              icmp.type != ICMPV6_TYPE_ROUTER_ADVERT) {
            continue;
          }
        }

        if (!dec_ok) {
          static uint32_t s_last_decrypt_fail_ms = 0;
          uint32_t now_fail = millis();
          if (now_fail - s_last_decrypt_fail_ms > 1000) {
            s_last_decrypt_fail_ms = now_fail;
            ESP_LOGD(TAG, "RX decrypt failed len=%u fcf=0x%04X seq=%u for dev=%s",
                     (unsigned)pkt.length, mac.fcf, mac.seq, cfg.serial_no.c_str());
          }
        }

        if (dec_ok) {
          uint8_t rx_seq = mac.seq;
          uint32_t rx_fc = (decrypted.size() >= 8 && decrypted[3] == 0x04) ?
                           (decrypted[4] | ((uint32_t)decrypted[5] << 8) | ((uint32_t)decrypted[6] << 16) | ((uint32_t)decrypted[7] << 24)) : 0;


          bool is_for_us = !mac.is_broadcast &&
                           ((std::memcmp(cfg.mac_addr, mac.dst_mac, 8) == 0) ||
                            (std::memcmp(cfg.mac_addr, mac.dst_mac, 6) == 0) ||
                            (cfg.short_addr != 0 && cfg.short_addr == (mac.dst_mac[0] | ((uint16_t)mac.dst_mac[1] << 8))));

          if (is_for_us) {
            for_us = true;
            if (rx_fc > 0) {
              ESP_LOGD(TAG, "Decrypted RX frame len=%d seq=%u fc=%lu for dev=%s (key=%s)", (int)decrypted.size(),
                       rx_seq, (unsigned long)rx_fc, cfg.serial_no.c_str(), used_key);
            } else {
              ESP_LOGD(TAG, "Decrypted RX frame len=%d seq=%u for dev=%s (key=%s)", (int)decrypted.size(),
                       rx_seq, cfg.serial_no.c_str(), used_key);
            }

            // Immediately emit 802.15.4 Enhanced MAC ACK (0xEE42) if requested by Bridge
            if (auto_mac_ack_ && (mac.fcf & 0x0020)) {
              std::vector<uint8_t> mac_ack = protocol::build_enhanced_mac_ack(rx_seq, cfg.mac_addr, mac.src_mac);
              transmit_frame(mac_ack);
              ESP_LOGD(TAG, "[%s] Emitted Enhanced MAC ACK seq=%u (0xEE42, 29B) to Bridge",
                       cfg.serial_no.c_str(), rx_seq);
            }
          } else {
            if (!logged_broadcast) {
              if (rx_fc > 0) {
                ESP_LOGD(TAG, "Decrypted RX frame len=%d seq=%u fc=%lu (key=%s)", (int)decrypted.size(),
                         rx_seq, (unsigned long)rx_fc, used_key);
              } else {
                ESP_LOGD(TAG, "Decrypted RX frame len=%d seq=%u (key=%s)", (int)decrypted.size(),
                         rx_seq, used_key);
              }
              logged_broadcast = true;
            }
          }

          // Compressed source address: cleartext prefix is frame[11..15],
          // remaining 3 bytes are plaintext[0..2].
          if (mac.fcf != 0xE849 && mac.fcf != 0xE840 && decrypted.size() >= 3) {
            std::memcpy(mac.src_mac + 5, decrypted.data(), 3);
          }

          // cfg is a reference to the live config, so take a copy to compare
          // against after the frame is processed.
          const EmulatedDeviceConfig before = cfg;
          bool was_operational = (before.state == STATE_OPERATIONAL);
          bool had_op_key = before.has_op_key;
          bool had_token = before.has_session_token;
          std::vector<OutboundFrame> outbound;
          dev.process_inbound_decrypted(mac, decrypted.data(), decrypted.size(), outbound, active_key);
          const auto &after = dev.get_config();
          bool key_arrived = !had_op_key && after.has_op_key;
          // Capture goes listen-only after the join finishes, not when the key
          // arrives: d/pair comes before auth/token on the same join.
          if (capture_ && !sniff_only_ && !was_operational && after.state == STATE_OPERATIONAL) {
            sniff_only_ = true;
            ESP_LOGI(TAG, "Capture: %s operational, transmit off, listen only", after.serial_no.c_str());
          }
          bool config_changed = (!was_operational && after.state == STATE_OPERATIONAL) ||
                                (before.zone_id != after.zone_id) ||
                                (before.is_measuring_leader != after.is_measuring_leader) ||
                                (before.home_id != after.home_id) ||
                                (had_token != after.has_session_token) ||
                                (before.setpoint_temp_celsius != after.setpoint_temp_celsius) ||
                                (before.zone_mode != after.zone_mode) ||
                                (before.pid_kp_raw != after.pid_kp_raw) ||
                                (before.pid_ki_raw != after.pid_ki_raw) ||
                                (before.pid_kd_raw != after.pid_kd_raw);
          // Answer first, then write flash: an NVS commit can take tens of ms
          // and the bridge is waiting for the CoAP reply.
          bool token_now = !had_token && after.has_session_token;
          for (size_t i = 0; i < outbound.size(); i++) {
            if (i > 0) {
              vTaskDelay(pdMS_TO_TICKS(40));
            }
            // force=token_now: the auth/token reply that completes a capture
            // join is still sent although sniff_only_ was just set above.
            transmit_frame(outbound[i], token_now);
          }
          if (key_arrived || config_changed) {
            save_to_nvs();
          }
          if (key_arrived) {
            ESP_LOGI(TAG, "Network key received for %s and saved", after.serial_no.c_str());
          }
          if (config_changed) {
            ESP_LOGI(TAG, "Device %s state/config saved to NVS (zone=%lu, leader=%d, setpoint=%.2fC, mode=%u, Kp=%u, Ki=%u, Kd=%u).",
                     after.serial_no.c_str(), (unsigned long)after.zone_id, after.is_measuring_leader,
                     after.setpoint_temp_celsius, after.zone_mode,
                     after.pid_kp_raw, after.pid_ki_raw, after.pid_kd_raw);
          }
        }
      }
    }
    // Capture only: decrypt house frames addressed to real devices with the
    // network key and log their CoAP, so a live exchange can be compared with
    // ours. Log only; nothing here is answered.
    if (capture_ && !for_us && !mac.is_ack && !devices_.empty()) {
      std::vector<uint8_t> decrypted;
      const char *key_name = "op";
      bool opened = devices_[0].get_config().has_op_key &&
                     protocol::decrypt_ccm(pkt.data, pkt.length, devices_[0].get_config().op_key, decrypted);
      if (!opened && protocol::decrypt_ccm(pkt.data, pkt.length, PAIRING_KEY, decrypted)) {
        opened = true;
        key_name = "pair";
      }
      if (opened) {
        strip_verified_crc(pkt.data, decrypted);
        uint8_t disp = (decrypted.size() >= 9 && decrypted[3] == 0x04) ? decrypted[8] : 0;
        uint16_t src_port = 0, dst_port = 0;
        int off = protocol::find_coap_offset(decrypted.data(), decrypted.size(), &src_port, &dst_port, nullptr);
        if (off > 0 && (size_t) off < decrypted.size()) {
          ParsedCoAP coap = protocol::parse_coap(decrypted.data() + off, decrypted.size() - off);
          if (coap.ok) {
            bool opt7 = false, opt2048 = false;
            char opts[96];
            size_t on = 0;
            opts[0] = '\0';
            char cf[12] = "-";
            for (const auto &opt : coap.options) {
              if (opt.num == 7) opt7 = true;
              if (opt.num == 2048) opt2048 = true;
              if (opt.num == 12 && !opt.value.empty()) {
                unsigned fmt = opt.value[0];
                if (opt.value.size() > 1) fmt = (fmt << 8) | opt.value[1];
                snprintf(cf, sizeof(cf), "%u", fmt);
              }
              if (on < sizeof(opts) - 8) {
                on += snprintf(opts + on, sizeof(opts) - on, "%u ", opt.num);
              }
            }
            uint16_t dst_short = mac.dst_mac[0] | ((uint16_t) mac.dst_mac[1] << 8);
            ESP_LOGI(TAG, "SNIFF key=%s fcf=0x%04X seq=%u len=%u disp=0x%02X dst=0x%04X ports=%u->%u type=%u code=%u.%02u mid=0x%04X path='%s' payload=%uB tkl=%u opt7=%d opt2048=%d cf=%s opts=[%s]",
                     key_name, mac.fcf, mac.seq, (unsigned) pkt.length, disp, dst_short, src_port, dst_port,
                     coap.type, coap.code >> 5, coap.code & 0x1F, coap.mid, coap.uri_path.c_str(),
                     (unsigned) coap.payload.size(), (unsigned) coap.token.size(), opt7 ? 1 : 0, opt2048 ? 1 : 0,
                     cf, opts);
            bool pairing_msg = coap.uri_path.find("auth") != std::string::npos ||
                               coap.uri_path.find("pair") != std::string::npos;
            // Bridge replies to auth/token have an empty path. Keep those bodies too.
            bool bridge_reply = src_port == 4005 && coap.type == COAP_TYPE_ACK && !coap.payload.empty() &&
                                coap.payload.size() <= 80 &&
                                (coap.code == COAP_CODE_CONTENT || coap.code == COAP_CODE_CREATED ||
                                 coap.code == 0x80);
            if (pairing_msg || bridge_reply) {
              ESP_LOGD(TAG, "SNIFF detail path='%s' mid=0x%04X cf=%s payload=%uB",
                       coap.uri_path.c_str(), coap.mid, cf, (unsigned) coap.payload.size());
              for (const auto &opt : coap.options) {
                char olab[32];
                snprintf(olab, sizeof(olab), "SNIFF opt %u", opt.num);
                log_hex_full(olab, opt.value.data(), opt.value.size());
              }
              char plab[48];
              snprintf(plab, sizeof(plab), "SNIFF body '%s'", coap.uri_path.c_str());
              log_hex_full(plab, coap.payload.data(), coap.payload.size());
            }
          }
        }
      }
    }
    xSemaphoreGiveRecursive(devices_mutex_);
  }
}

void TadoEmulatorComponent::add_device(const EmulatedDeviceConfig &cfg) {
  if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(100)) == pdTRUE) {
    devices_.emplace_back(cfg);
    xSemaphoreGiveRecursive(devices_mutex_);
  }
}

RUStateMachine *TadoEmulatorComponent::find_device(const std::string &serial) {
  if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(100)) == pdTRUE) {
    for (auto &dev : devices_) {
      if (dev.get_config().serial_no == serial) {
        xSemaphoreGiveRecursive(devices_mutex_);
        return &dev;
      }
    }
    xSemaphoreGiveRecursive(devices_mutex_);
  }
  return nullptr;
}

// ---------------------------------------------------------------------------
// NVS Persistence
// ---------------------------------------------------------------------------

void TadoEmulatorComponent::save_to_nvs() {
  if (devices_mutex_ == nullptr) return;
  if (xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(100)) != pdTRUE) return;

  nvs_handle_t handle;
  esp_err_t err = nvs_open("tado_emul", NVS_READWRITE, &handle);
  if (err != ESP_OK) {
    xSemaphoreGiveRecursive(devices_mutex_);
    return;
  }

  uint32_t count = devices_.size();
  nvs_set_u32(handle, "dev_count", count);

  for (uint32_t i = 0; i < count; i++) {
    std::string prefix = "d" + std::to_string(i) + "_";
    const auto &cfg = devices_[i].get_config();
    nvs_set_str(handle, (prefix + "ser").c_str(), cfg.serial_no.c_str());
    nvs_set_blob(handle, (prefix + "mac").c_str(), cfg.mac_addr, 8);
    nvs_set_blob(handle, (prefix + "opk").c_str(), cfg.op_key, 16);
    nvs_set_blob(handle, (prefix + "fak").c_str(), cfg.factory_key, 16);
    nvs_set_blob(handle, (prefix + "tok").c_str(), cfg.session_token, 8);
    nvs_set_u8(handle, (prefix + "st").c_str(), (uint8_t)cfg.state);
    nvs_set_u32(handle, (prefix + "hid").c_str(), cfg.home_id);
    nvs_set_u32(handle, (prefix + "zid").c_str(), cfg.zone_id);
    nvs_set_u8(handle, (prefix + "zrl").c_str(), cfg.zone_role);
    nvs_set_u8(handle, (prefix + "ldr").c_str(), cfg.is_measuring_leader ? 1 : 0);
    nvs_set_blob(handle, (prefix + "ibm").c_str(), cfg.ib_mac, 8);
    nvs_set_u32(handle, (prefix + "fc").c_str(), cfg.frame_counter);
    uint32_t raw_sp = (uint32_t)(cfg.setpoint_temp_celsius * 100.0f);
    nvs_set_u32(handle, (prefix + "sp").c_str(), raw_sp);
    nvs_set_u8(handle, (prefix + "zm").c_str(), cfg.zone_mode);
    nvs_set_u16(handle, (prefix + "kp").c_str(), cfg.pid_kp_raw);
    nvs_set_u16(handle, (prefix + "ki").c_str(), cfg.pid_ki_raw);
    nvs_set_u16(handle, (prefix + "kd").c_str(), cfg.pid_kd_raw);
    nvs_set_i32(handle, (prefix + "acc").c_str(), cfg.pid_accumulator);
    nvs_set_i16(handle, (prefix + "pt").c_str(), cfg.pid_prev_temp_raw);
  }

  nvs_commit(handle);
  nvs_close(handle);
  xSemaphoreGiveRecursive(devices_mutex_);
}

void TadoEmulatorComponent::load_from_nvs() {
  if (devices_mutex_ == nullptr) return;
  if (xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(100)) != pdTRUE) return;

  nvs_handle_t handle;
  esp_err_t err = nvs_open("tado_emul", NVS_READONLY, &handle);
  if (err != ESP_OK) {
    xSemaphoreGiveRecursive(devices_mutex_);
    return;
  }

  uint32_t count = 0;
  nvs_get_u32(handle, "dev_count", &count);

  devices_.clear();
  for (uint32_t i = 0; i < count; i++) {
    std::string prefix = "d" + std::to_string(i) + "_";
    EmulatedDeviceConfig cfg;
    char sbuf[32]{0};
    size_t slen = sizeof(sbuf);
    if (nvs_get_str(handle, (prefix + "ser").c_str(), sbuf, &slen) == ESP_OK) {
      cfg.serial_no = sbuf;
    }
    size_t blen = 8;
    nvs_get_blob(handle, (prefix + "mac").c_str(), cfg.mac_addr, &blen);
    blen = 16;
    // save_to_nvs writes the blob even when no key arrived; all zero means none.
    if (nvs_get_blob(handle, (prefix + "opk").c_str(), cfg.op_key, &blen) == ESP_OK) {
      for (size_t b = 0; b < 16; b++) {
        if (cfg.op_key[b] != 0) { cfg.has_op_key = true; break; }
      }
    }
    blen = 16;
    if (nvs_get_blob(handle, (prefix + "fak").c_str(), cfg.factory_key, &blen) == ESP_OK) cfg.has_factory_key = true;
    blen = 8;
    if (nvs_get_blob(handle, (prefix + "tok").c_str(), cfg.session_token, &blen) == ESP_OK) {
      bool all_zero = true;
      for (size_t b = 0; b < 8; b++) {
        if (cfg.session_token[b] != 0) { all_zero = false; break; }
      }
      cfg.has_session_token = !all_zero;
    }
    uint8_t st = 0;
    nvs_get_u8(handle, (prefix + "st").c_str(), &st);
    cfg.state = (RUState)st;
    nvs_get_u32(handle, (prefix + "hid").c_str(), &cfg.home_id);
    nvs_get_u32(handle, (prefix + "zid").c_str(), &cfg.zone_id);
    nvs_get_u8(handle, (prefix + "zrl").c_str(), &cfg.zone_role);
    uint8_t ldr = 0;
    if (nvs_get_u8(handle, (prefix + "ldr").c_str(), &ldr) == ESP_OK) {
      cfg.is_measuring_leader = (ldr == 1);
    }
    blen = 8;
    if (nvs_get_blob(handle, (prefix + "ibm").c_str(), cfg.ib_mac, &blen) == ESP_OK) cfg.ib_mac_known = true;
    uint32_t fc = 1;
    if (nvs_get_u32(handle, (prefix + "fc").c_str(), &fc) == ESP_OK && fc > 0) {
      cfg.frame_counter = fc + 100;
    }
    uint32_t raw_sp = 0;
    if (nvs_get_u32(handle, (prefix + "sp").c_str(), &raw_sp) == ESP_OK && raw_sp > 0) {
      cfg.setpoint_temp_celsius = raw_sp / 100.0f;
    }
    uint8_t zm = 0;
    if (nvs_get_u8(handle, (prefix + "zm").c_str(), &zm) == ESP_OK) {
      cfg.zone_mode = zm;
    }
    uint16_t kp = 1000;
    if (nvs_get_u16(handle, (prefix + "kp").c_str(), &kp) == ESP_OK) cfg.pid_kp_raw = kp;
    uint16_t ki = 500;
    if (nvs_get_u16(handle, (prefix + "ki").c_str(), &ki) == ESP_OK) cfg.pid_ki_raw = ki;
    uint16_t kd = 1500;
    if (nvs_get_u16(handle, (prefix + "kd").c_str(), &kd) == ESP_OK) cfg.pid_kd_raw = kd;
    int32_t acc = 0;
    if (nvs_get_i32(handle, (prefix + "acc").c_str(), &acc) == ESP_OK) cfg.pid_accumulator = acc;
    int16_t pt = 2150;
    if (nvs_get_i16(handle, (prefix + "pt").c_str(), &pt) == ESP_OK) cfg.pid_prev_temp_raw = pt;

    cfg.derive_short_addr();
    devices_.emplace_back(cfg);
  }
  nvs_close(handle);
  xSemaphoreGiveRecursive(devices_mutex_);
}

// ---------------------------------------------------------------------------
// AsyncWebHandler REST API
// ---------------------------------------------------------------------------

bool TadoEmulatorComponent::canHandle(AsyncWebServerRequest *request) const {
#if USE_ESP32
  char url_buf[AsyncWebServerRequest::URL_BUF_SIZE];
  StringRef url = request->url_to(url_buf);
#else
  const auto &url = request->url();
#endif
  if (url == "/api/status" || url == "/api/cmd") return true;
  return false;
}

static bool constant_time_eq(const std::string &a, const std::string &b) {
  if (a.length() != b.length()) return false;
  uint8_t result = 0;
  for (size_t i = 0; i < a.length(); i++) {
    result |= (uint8_t)(a[i] ^ b[i]);
  }
  return result == 0;
}

void TadoEmulatorComponent::handleBody(AsyncWebServerRequest *request, uint8_t *data, size_t len, size_t index, size_t total) {
  if (index == 0) pending_bodies_[request].clear();
  pending_bodies_[request].append((const char *)data, len);
}

void TadoEmulatorComponent::handleRequest(AsyncWebServerRequest *request) {
#if USE_ESP32
  char url_buf[AsyncWebServerRequest::URL_BUF_SIZE];
  StringRef url = request->url_to(url_buf);
#else
  const auto &url = request->url();
#endif
  // API key validation (if configured)
  if (!api_key_.empty()) {
    bool auth_ok = false;
    if (request->hasHeader("X-ESP-API-Key")) {
#if USE_ESP32
      auto hdr = request->get_header("X-ESP-API-Key");
      if (hdr.has_value() && constant_time_eq(*hdr, api_key_)) auth_ok = true;
#else
      const auto *hdr = request->getHeader("X-ESP-API-Key");
      if (hdr != nullptr && constant_time_eq(hdr->value().c_str(), api_key_)) auth_ok = true;
#endif
    }
    if (!auth_ok && request->hasArg("key")) {
      auth_ok = constant_time_eq(request->arg("key").c_str(), api_key_);
    }
    if (!auth_ok && request->hasArg("api_key")) {
      auth_ok = constant_time_eq(request->arg("api_key").c_str(), api_key_);
    }
    if (!auth_ok) {
      request->send(401, "application/json", "{\"error\":\"Unauthorized\"}");
      return;
    }
  }
  if (url == "/api/status") {
    handle_status_request(request);
  } else if (url == "/api/cmd") {
    std::string body;
    auto it = pending_bodies_.find(request);
    if (it != pending_bodies_.end()) {
      body = std::move(it->second);
      pending_bodies_.erase(it);
    }
    if (body.empty()) {
      if (request->hasArg("plain")) {
        body = request->arg("plain");
      } else if (request->hasArg("body")) {
        body = request->arg("body");
      }
    }
    handle_cmd_request(request, body);
  } else {
    request->send(404, "text/plain", "Not Found");
  }
}

void TadoEmulatorComponent::handle_status_request(AsyncWebServerRequest *request) {
  std::string json = "{\"devices\":[";
  if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(100)) == pdTRUE) {
    for (size_t i = 0; i < devices_.size(); i++) {
      if (i > 0) json += ",";
      const auto &cfg = devices_[i].get_config();
      json += "{\"serial\":\"" + cfg.serial_no + "\",";
      json += "\"state\":" + std::to_string((int)cfg.state) + ",";
      json += "\"temp\":" + std::to_string(cfg.target_temp_celsius) + ",";
      json += "\"hum\":" + std::to_string(cfg.target_humidity_pct) + ",";
      json += "\"bat\":" + std::to_string(cfg.target_battery_mv) + ",";
      json += "\"child_lock\":" + std::string(cfg.child_lock ? "true" : "false") + ",";
      json += "\"leader\":" + std::string(cfg.is_measuring_leader ? "true" : "false") + ",";
      json += "\"zone_id\":" + std::to_string(cfg.zone_id) + ",";
      json += "\"last_telemetry\":" + std::to_string(cfg.last_telemetry_ts) + "}";
    }
    xSemaphoreGiveRecursive(devices_mutex_);
  }
  json += "]}";
  request->send(200, "application/json", json.c_str());
}

static std::string url_decode(const std::string &in) {
  std::string out;
  out.reserve(in.length());
  for (size_t i = 0; i < in.length(); i++) {
    if (in[i] == '%' && i + 2 < in.length()) {
      auto hex = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
      };
      int v1 = hex(in[i + 1]), v2 = hex(in[i + 2]);
      if (v1 >= 0 && v2 >= 0) {
        out += (char)((v1 << 4) | v2);
        i += 2;
        continue;
      }
    } else if (in[i] == '+') {
      out += ' ';
    } else {
      out += in[i];
    }
  }
  return out;
}

static std::string json_get_str(const std::string &body, const std::string &key) {
  std::string target = "\"" + key + "\"";
  size_t k = body.find(target);
  if (k == std::string::npos) return "";
  size_t colon = body.find(':', k + target.length());
  if (colon == std::string::npos) return "";
  size_t q1 = body.find('"', colon + 1);
  if (q1 == std::string::npos) return "";
  size_t cur = q1 + 1;
  while (cur < body.length()) {
    if (body[cur] == '"' && body[cur - 1] != '\\') break;
    cur++;
  }
  if (cur >= body.length()) return "";
  std::string val = body.substr(q1 + 1, cur - q1 - 1);
  size_t esc = 0;
  while ((esc = val.find("\\\"", esc)) != std::string::npos) {
    val.erase(esc, 1);
  }
  return val;
}

static double json_get_num(const std::string &body, const std::string &key, double def_val = 0.0) {
  std::string target = "\"" + key + "\"";
  size_t k = body.find(target);
  if (k == std::string::npos) return def_val;
  size_t colon = body.find(':', k + target.length());
  if (colon == std::string::npos) return def_val;
  size_t val_start = colon + 1;
  while (val_start < body.length() && (body[val_start] == ' ' || body[val_start] == '\t')) val_start++;
  if (val_start >= body.length()) return def_val;
  size_t val_end = body.find_first_of(",}\r\n ", val_start);
  if (val_end == std::string::npos) val_end = body.length();
  std::string num_str = body.substr(val_start, val_end - val_start);
  char *endp = nullptr;
  double res = strtod(num_str.c_str(), &endp);
  return (endp == num_str.c_str()) ? def_val : res;
}

static std::string redact_sensitive_json(const std::string &input) {
  std::string result = input;
  const char *keys[] = {"op_key", "factory_key", "api_key"};
  for (const char *k : keys) {
    std::string pattern = std::string("\"") + k + "\"";
    size_t pos = 0;
    while ((pos = result.find(pattern, pos)) != std::string::npos) {
      size_t colon = result.find(':', pos + pattern.length());
      if (colon == std::string::npos) break;
      size_t q1 = result.find('"', colon + 1);
      if (q1 == std::string::npos) break;
      size_t q2 = result.find('"', q1 + 1);
      if (q2 == std::string::npos) break;
      result.replace(q1 + 1, q2 - q1 - 1, "***REDACTED***");
      pos = q1 + 15;
    }
  }
  return result;
}

static void hex_to_bytes(const std::string &hex, uint8_t *bytes, size_t max_len) {
  size_t len = hex.length() / 2;
  if (len > max_len) len = max_len;
  for (size_t i = 0; i < len; i++) {
    auto h2b = [](char c) -> uint8_t {
      if (c >= '0' && c <= '9') return c - '0';
      if (c >= 'a' && c <= 'f') return c - 'a' + 10;
      if (c >= 'A' && c <= 'F') return c - 'A' + 10;
      return 0;
    };
    bytes[i] = (h2b(hex[i * 2]) << 4) | h2b(hex[i * 2 + 1]);
  }
}

void TadoEmulatorComponent::handle_cmd_request(AsyncWebServerRequest *request, const std::string &raw_body) {
  if (raw_body.empty()) {
    request->send(400, "application/json", "{\"error\":\"Empty body\"}");
    return;
  }

  std::string body = raw_body;
  if (body.rfind("plain=", 0) == 0) {
    body = url_decode(body.substr(6));
  } else if (body.find('%') != std::string::npos) {
    body = url_decode(body);
  }

  ESP_LOGI(TAG, "API CMD received: %s", redact_sensitive_json(body).c_str());

  std::string cmd = json_get_str(body, "cmd");

  // 1. send_telemetry
  if (cmd == "send_telemetry" || cmd == "telemetry" || (cmd.empty() && (body.find("send_telemetry") != std::string::npos || body.find("telemetry") != std::string::npos))) {
    std::string ser = json_get_str(body, "serial");
    if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(200)) == pdTRUE) {
      for (auto &dev : devices_) {
        const auto &cfg = dev.get_config();
        if (ser.empty() || cfg.serial_no == ser || body.find(cfg.serial_no) != std::string::npos) {
          float temp = (float)json_get_num(body, "temp_celsius", cfg.target_temp_celsius);
          float hum = (float)json_get_num(body, "humidity_percent", cfg.target_humidity_pct);
          uint16_t bat = (uint16_t)json_get_num(body, "battery_mv", cfg.target_battery_mv);

          // Force d/sen emission by resetting throttle (API-triggered = always send both z/p + d/sen)
          dev.get_config_mut().last_sen_tx_ts = 0;

          std::vector<OutboundFrame> outbound;
          dev.trigger_telemetry(temp, hum, bat, outbound);
          for (const auto &f : outbound) {
            transmit_frame(f);
          }
          xSemaphoreGiveRecursive(devices_mutex_);
          request->send(200, "application/json", "{\"ok\":true,\"message\":\"Telemetry dispatched over RF\"}");
          return;
        }
      }
      xSemaphoreGiveRecursive(devices_mutex_);
    }
    request->send(404, "application/json", "{\"error\":\"Emulated device not found\"}");
    return;
  }

  // 2. sync (Reboot recovery / credential restoration - no RF pairing)
  if (cmd == "sync" || (cmd.empty() && (body.find("\"sync\"") != std::string::npos || body.find("cmd\":\"sync\"") != std::string::npos))) {
    std::string ser = json_get_str(body, "serial");
    if (ser.empty()) {
      request->send(400, "application/json", "{\"error\":\"Missing serial for sync\"}");
      return;
    }

    EmulatedDeviceConfig cfg;
    cfg.serial_no = ser;
    cfg.ipv6_address = json_get_str(body, "ipv6");
    cfg.home_id = (uint32_t)json_get_num(body, "home_id", 0);
    cfg.zone_id = (uint32_t)json_get_num(body, "zone_id", 0);
    cfg.is_measuring_leader = (body.find("\"is_measuring_leader\":true") != std::string::npos ||
                               body.find("\"leader\":true") != std::string::npos);

    std::string mac_hex = json_get_str(body, "mac");
    if (!mac_hex.empty() && mac_hex.length() >= 16) {
      hex_to_bytes(mac_hex, cfg.mac_addr, 8);
    }
    cfg.derive_short_addr();

    std::string opk = json_get_str(body, "op_key");
    if (!opk.empty() && opk.length() >= 32) {
      hex_to_bytes(opk, cfg.op_key, 16);
      cfg.has_op_key = true;
      cfg.state = STATE_OPERATIONAL;
    }

    std::string fk = json_get_str(body, "factory_key");
    if (!fk.empty()) {
      hex_to_bytes(fk, cfg.factory_key, 16);
      cfg.has_factory_key = true;
    }

    std::string ib_mac_hex = json_get_str(body, "ib_mac");
    if (!ib_mac_hex.empty()) {
      hex_to_bytes(ib_mac_hex, cfg.ib_mac, 8);
      cfg.ib_mac_known = true;
    }

    std::string peer_va_hex = json_get_str(body, "peer_va_mac");
    if (!peer_va_hex.empty()) {
      hex_to_bytes(peer_va_hex, cfg.peer_va_mac, 8);
      cfg.peer_va_known = true;
    }

    cfg.setpoint_temp_celsius = (float)json_get_num(body, "setpoint_temp_celsius", cfg.setpoint_temp_celsius);
    cfg.zone_mode = (uint8_t)json_get_num(body, "zone_mode", cfg.zone_mode);

    if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(100)) == pdTRUE) {
      for (auto it = devices_.begin(); it != devices_.end(); ++it) {
        if (it->get_config().serial_no == ser) {
          const auto &old = it->get_config();
          if (!cfg.has_session_token && old.has_session_token) {
            std::memcpy(cfg.session_token, old.session_token, 8);
            cfg.has_session_token = true;
          }
          if (!cfg.has_op_key && old.has_op_key) {
            std::memcpy(cfg.op_key, old.op_key, 16);
            cfg.has_op_key = true;
            cfg.state = old.state;
          }
          if (!cfg.has_factory_key && old.has_factory_key) {
            std::memcpy(cfg.factory_key, old.factory_key, 16);
            cfg.has_factory_key = true;
          }
          if (!cfg.ib_mac_known && old.ib_mac_known) {
            std::memcpy(cfg.ib_mac, old.ib_mac, 8);
            cfg.ib_mac_known = true;
          }
          if (!cfg.peer_va_known && old.peer_va_known) {
            std::memcpy(cfg.peer_va_mac, old.peer_va_mac, 8);
            cfg.peer_va_known = true;
          }
          if (cfg.home_id == 0 && old.home_id != 0) {
            cfg.home_id = old.home_id;
          }
          if (cfg.zone_id == 0 && old.zone_id != 0) {
            cfg.zone_id = old.zone_id;
          }
          if (old.frame_counter > cfg.frame_counter) {
            cfg.frame_counter = old.frame_counter;
          }
          devices_.erase(it);
          break;
        }
      }
      devices_.emplace_back(cfg);
      save_to_nvs();
      xSemaphoreGiveRecursive(devices_mutex_);
      ESP_LOGI(TAG, "Device %s synced and operational (setpoint=%.2fC, mode=%u)",
               ser.c_str(), cfg.setpoint_temp_celsius, cfg.zone_mode);
      request->send(200, "application/json", "{\"ok\":true,\"message\":\"Device synced\"}");
      return;
    }
  }

  // Portal sends {"clear_nvs":true} with no cmd field. Without this the
  // button returns 400 and the failed RUs stay in NVS.
  if (cmd == "clear_nvs" || (cmd.empty() && body.find("clear_nvs") != std::string::npos)) {
    if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(200)) == pdTRUE) {
      devices_.clear();
      xSemaphoreGiveRecursive(devices_mutex_);
    }
    nvs_handle_t handle;
    if (nvs_open("tado_emul", NVS_READWRITE, &handle) == ESP_OK) {
      nvs_erase_all(handle);
      nvs_commit(handle);
      nvs_close(handle);
    }
    ESP_LOGI(TAG, "NVRAM cleared");
    request->send(200, "application/json", "{\"ok\":true,\"message\":\"NVRAM cleared\"}");
    return;
  }

  // 3. pair / pair_device
  if (cmd == "pair" || cmd == "pair_device" || (cmd.empty() && body.find("pair") != std::string::npos)) {
    std::string new_ser = json_get_str(body, "serial");
    if (new_ser.empty()) new_ser = "RU" + std::to_string(2400000000ULL + (millis() % 90000000ULL));

    EmulatedDeviceConfig cfg;
    cfg.serial_no = new_ser;
    cfg.ipv6_address = json_get_str(body, "ipv6");
    cfg.home_id = (uint32_t)json_get_num(body, "home_id", 0);
    cfg.zone_id = (uint32_t)json_get_num(body, "zone_id", 0);
    cfg.state = STATE_PAIR_BROADCAST_RS;

    // 8-byte MAC address: use explicit "mac" from ws-server payload if provided
    std::string mac_hex = json_get_str(body, "mac");
    if (!mac_hex.empty() && mac_hex.length() >= 16) {
      hex_to_bytes(mac_hex, cfg.mac_addr, 8);
    } else {
      uint32_t num = 0;
      if (new_ser.length() > 2) {
        num = (uint32_t)strtoul(new_ser.substr(2).c_str(), nullptr, 10);
      }
      cfg.mac_addr[0] = num & 0xFF;
      cfg.mac_addr[1] = (num >> 8) & 0xFF;
      cfg.mac_addr[2] = (num >> 16) & 0xFF;
      cfg.mac_addr[3] = (num >> 24) & 0xFF;
      cfg.mac_addr[4] = 0x07;
      cfg.mac_addr[5] = 0xC5;
      cfg.mac_addr[6] = 0x1B;
      cfg.mac_addr[7] = 0x00;
    }
    cfg.derive_short_addr();

    std::string fk = json_get_str(body, "factory_key");
    if (!fk.empty()) {
      hex_to_bytes(fk, cfg.factory_key, 16);
      cfg.has_factory_key = true;
    }

    // Portal pair payload includes the bridge. Keep it so pairing can unicast
    // instead of waiting for a broadcast router advertisement that never arrived.
    std::string ib_mac_hex = json_get_str(body, "ib_mac");
    if (!ib_mac_hex.empty() && ib_mac_hex.length() >= 16) {
      hex_to_bytes(ib_mac_hex, cfg.ib_mac, 8);
      cfg.ib_mac_known = true;
      cfg.state = STATE_PAIR_UNICAST_RS;
    } else {
      cfg.ib_mac_known = false;
      std::memset(cfg.ib_mac, 0, 8);
      cfg.state = STATE_PAIR_BROADCAST_RS;
    }

    if (devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(100)) == pdTRUE) {
      for (auto it = devices_.begin(); it != devices_.end(); ++it) {
        if (it->get_config().serial_no == new_ser) {
          devices_.erase(it);
          break;
        }
      }
      devices_.emplace_back(cfg);
      auto &new_dev = devices_.back();
      sniff_only_ = false;
      std::vector<OutboundFrame> outbound;
      new_dev.trigger_pairing(outbound);
      for (const auto &f : outbound) {
        transmit_frame(f, true);
      }
      save_to_nvs();
      xSemaphoreGiveRecursive(devices_mutex_);
      ESP_LOGI(TAG, "Pairing initiated for %s over RF", new_ser.c_str());
      request->send(200, "application/json", "{\"ok\":true,\"message\":\"Pairing initiated\"}");
      return;
    }
  }

  // 4. remove / remove_device
  if (cmd == "remove" || cmd == "remove_device" || (cmd.empty() && body.find("remove") != std::string::npos)) {
    std::string ser = json_get_str(body, "serial");
    if (!ser.empty() && devices_mutex_ != nullptr && xSemaphoreTakeRecursive(devices_mutex_, pdMS_TO_TICKS(100)) == pdTRUE) {
      for (auto it = devices_.begin(); it != devices_.end(); ++it) {
        if (it->get_config().serial_no == ser) {
          devices_.erase(it);
          save_to_nvs();
          ESP_LOGI(TAG, "Device %s removed from NVS", ser.c_str());
          xSemaphoreGiveRecursive(devices_mutex_);
          request->send(200, "application/json", "{\"ok\":true,\"message\":\"Device removed\"}");
          return;
        }
      }
      xSemaphoreGiveRecursive(devices_mutex_);
      request->send(404, "application/json", "{\"error\":\"Device not found\"}");
      return;
    }
  }

  request->send(400, "application/json", "{\"error\":\"Unknown command\"}");
}

} // namespace tado_emulator
} // namespace esphome
