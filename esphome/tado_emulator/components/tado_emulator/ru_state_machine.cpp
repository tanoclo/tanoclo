/**
 * @file ru_state_machine.cpp
 * @brief Implementation of Room Unit event-driven finite state machine.
 */

#include "ru_state_machine.h"
#include <esp_timer.h>
#include <esp_random.h>
#include <esphome/core/log.h>

#include <cmath>
#include <algorithm>

namespace esphome {
namespace tado_emulator {

static const char *const TAG = "tado_ru_fsm";
static const uint8_t BROADCAST_MAC[8] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

RUStateMachine::RUStateMachine(const EmulatedDeviceConfig &cfg) : config_(cfg) {
  config_.derive_short_addr();
  config_.last_telemetry_ts = (uint32_t)(esp_timer_get_time() / 1000000ULL);
  config_.last_fallback_push_ts = config_.last_telemetry_ts;
  config_.last_sen_tx_ts = 0;
  config_.last_zp_tx_ts = 0;
  config_.last_act_tx_ts = 0;
}

uint8_t RUStateMachine::calculate_periodic_pid() {
  if (config_.zone_mode != 1) {
    config_.current_demand_percent = 0;
    return 0;
  }

  int32_t current_raw = (int32_t)std::round(config_.target_temp_celsius * 100.0f);
  int32_t setpoint_raw = (int32_t)std::round(config_.setpoint_temp_celsius * 100.0f);
  int32_t prev_raw = config_.pid_prev_temp_raw;

  int32_t kp = config_.pid_kp_raw;
  int32_t ki = config_.pid_ki_raw;
  int32_t kd = config_.pid_kd_raw;

  // PID anti-windup clamp: 3,000,000 / Ki
  int32_t max_acc = (ki > 0) ? (3000000 / ki) : 0;
  int32_t new_acc = config_.pid_accumulator + (setpoint_raw - current_raw);
  if (new_acc > max_acc) {
    config_.pid_accumulator = max_acc;
  } else if (new_acc < 0) {
    config_.pid_accumulator = 0;
  } else {
    config_.pid_accumulator = new_acc;
  }

  // I term = (Ki * accumulator) / 30000
  config_.pid_i_state = (ki * config_.pid_accumulator) / 30000;
  // D term = (Kd * (current - previous)) / 2000 (dynamic braking on rate of rise)
  config_.pid_d_state = (kd * (current_raw - prev_raw)) / 2000;
  // P term = (Kp * (setpoint - current)) / 2000
  int32_t p_term = (kp * (setpoint_raw - current_raw)) / 2000;

  // Closed loop: clamp(P + I - D, 0, 100)
  int32_t demand = (p_term + config_.pid_i_state) - config_.pid_d_state;
  if (demand > 100) demand = 100;
  if (demand < 0) demand = 0;

  config_.current_demand_percent = (uint8_t)demand;
  config_.pid_prev_temp_raw = (int16_t)current_raw;
  return (uint8_t)demand;
}

uint8_t RUStateMachine::calculate_immediate_pid() {
  if (config_.zone_mode != 1) {
    config_.current_demand_percent = 0;
    return 0;
  }

  int32_t current_raw = (int32_t)std::round(config_.target_temp_celsius * 100.0f);
  int32_t setpoint_raw = (int32_t)std::round(config_.setpoint_temp_celsius * 100.0f);
  int32_t kp = config_.pid_kp_raw;

  int32_t p_term = (kp * (setpoint_raw - current_raw)) / 2000;
  // Uses existing cached I_state and D_state
  int32_t demand = (p_term + config_.pid_i_state) - config_.pid_d_state;
  if (demand > 100) demand = 100;
  if (demand < 0) demand = 0;

  config_.current_demand_percent = (uint8_t)demand;
  return (uint8_t)demand;
}

void RUStateMachine::trigger_telemetry(float temp_c, float hum_pct, uint16_t battery_mv,
                                      std::vector<OutboundFrame> &outbound_frames) {
  uint32_t now_s = (uint32_t)(esp_timer_get_time() / 1000000ULL);
  config_.target_temp_celsius = temp_c;
  config_.target_humidity_pct = hum_pct;
  config_.target_battery_mv = battery_mv;
  config_.last_telemetry_ts = now_s;
  config_.last_external_telemetry_ts = now_s;

  // Recalculate immediate PID demand with updated temperature
  calculate_immediate_pid();

  ESP_LOGI(TAG, "[%s] Trigger telemetry: temp=%.2fC hum=%.1f%% bat=%dmV demand=%u%%",
           config_.serial_no.c_str(), temp_c, hum_pct, battery_mv, config_.current_demand_percent);

  // 1. Device sensor (/d/{serial}/sen) to Bridge
  std::vector<uint8_t> tlv = protocol::build_d_sen_tlv(temp_c, hum_pct, battery_mv,
                                                      config_.target_ambient_light, 0, 0);
  std::string path = "d/" + config_.serial_no + "/sen";
  OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, path,
                                                  tlv.data(), tlv.size(), config_.ib_mac);
  if (!frame.empty()) {
    outbound_frames.push_back(std::move(frame));
    config_.last_sen_tx_ts = now_s;
    config_.last_reported_temp = temp_c;
  }

  // 2. Zone parameters (/z/p) to Bridge coordinator
  if (config_.is_measuring_leader && config_.ib_mac_known) {
    std::vector<uint8_t> z_tlv = protocol::build_z_p_tlv(temp_c, hum_pct, config_.current_demand_percent);
    std::string zp_query = (config_.zone_id > 0) ? ("lid=" + std::to_string(config_.zone_id)) : "";
    OutboundFrame z_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, "z/p",
                                                      z_tlv.data(), z_tlv.size(), config_.ib_mac,
                                                      -1, 4, 0, 1800, zp_query);
    if (!z_frame.empty()) {
      outbound_frames.push_back(std::move(z_frame));
      config_.last_zp_tx_ts = now_s;
    }
  }
}

void RUStateMachine::trigger_pairing(std::vector<OutboundFrame> &outbound_frames) {
  config_.state = STATE_PAIR_BROADCAST_RS;
  config_.pair_tx_count_ = 0;
  config_.last_pair_tx_time_ = 0;
  config_.pending_cons.clear();

  // Keep an ib_mac the portal sent. The solicitation itself must still be a
  // real broadcast (49 E8): a known ib_mac would otherwise make it unicast,
  // and the bridge does not answer that with a router advertisement.
  ESP_LOGI(TAG, "[%s] trigger_pairing: Emitting broadcast Router Solicitation (RS)", config_.serial_no.c_str());
  std::vector<uint8_t> rs_pt = protocol::build_router_solicitation(config_.mac_addr, nullptr);
  OutboundFrame frame = build_encrypted_icmp_frame(rs_pt, BROADCAST_MAC);
  if (!frame.empty()) {
    outbound_frames.push_back(std::move(frame));
  }
}

void RUStateMachine::tick(uint32_t now_ms, uint32_t now_s, std::vector<OutboundFrame> &outbound_frames) {
  // Periodic cleanup of acknowledged requests and pending response ACKs
  for (auto it = mac_acked_requests_.begin(); it != mac_acked_requests_.end(); ) {
    if (now_ms - it->timestamp_ms > 60000) {
      it = mac_acked_requests_.erase(it);
    } else {
      ++it;
    }
  }
  for (auto it = pending_response_acks_.begin(); it != pending_response_acks_.end(); ) {
    if (now_ms - it->timestamp_ms > 60000) {
      it = pending_response_acks_.erase(it);
    } else {
      ++it;
    }
  }

  // Purge expired 6LoWPAN fragment reassembly context (timeout ~120s)
  if (fragment_reassembly_.active) {
    uint32_t elapsed = (now_ms >= fragment_reassembly_.timestamp_ms) ?
                       (now_ms - fragment_reassembly_.timestamp_ms) : 0;
    if (elapsed > 120000) {
      ESP_LOGW(TAG, "[%s] 6LoWPAN fragment reassembly timed out (tag=0x%04X, uncomp=%u, elapsed=%u ms) -> Purged",
               config_.serial_no.c_str(), fragment_reassembly_.tag,
               (unsigned)fragment_reassembly_.uncompressed_size, (unsigned)elapsed);
      fragment_reassembly_ = SixLoWPANReassembly{};
    }
  }

  // 0. CON retransmission engine (RFC 7252 §4.2) — runs in ALL states
  for (auto it = config_.pending_cons.begin(); it != config_.pending_cons.end(); ) {
    if (it->mac_confirmed) {
      // MAC confirmed delivery over RF; suppress RF retransmissions while waiting for upstream response
      ++it;
      continue;
    }
    if (now_ms >= it->next_tx_ms) {
      if (it->retries >= PendingCON::MAX_RETRANSMIT) {
        ESP_LOGW(TAG, "[%s] CON MID=0x%04X failed after %d retries",
                 config_.serial_no.c_str(), it->mid, it->retries);
        if (it->path.find("/config") != std::string::npos && config_.state == STATE_ONBOARD_ZONE_CONFIG) {
          ESP_LOGI(TAG, "[%s] Zone config settled -> requesting zone state", config_.serial_no.c_str());
          if (config_.home_id > 0 && config_.zone_id > 0 && config_.ib_mac_known) {
            std::string zs_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/s";
            OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET, zs_path, nullptr, 0, config_.ib_mac);
            if (!frame.empty()) outbound_frames.push_back(std::move(frame));
          }
          advance_onboarding(outbound_frames);
        }
        it = config_.pending_cons.erase(it);
        continue;
      }
      outbound_frames.emplace_back(it->frame, it->fc, it->seq);
      it->retries++;
      it->timeout_ms *= 2;  // Exponential backoff
      it->next_tx_ms = now_ms + it->timeout_ms;
      ESP_LOGD(TAG, "[%s] TX CoAP retransmit seq=%u fc=%lu mid=0x%04X path='%s' retry=%d next_in=%u ms",
               config_.serial_no.c_str(), it->seq, (unsigned long)it->fc, it->mid, it->path.c_str(),
               it->retries, (unsigned)it->timeout_ms);
      ++it;
    } else {
      ++it;
    }
  }

  // 1. Operational State: Autonomous heartbeats & Hourly maintenance burst
  if (config_.state == STATE_OPERATIONAL) {
    // Periodic closed-loop PID recalculation every 60s
    if (config_.last_pid_tick_ms == 0 || (now_ms - config_.last_pid_tick_ms >= 60000)) {
      config_.last_pid_tick_ms = now_ms;
      uint8_t prev_demand = config_.current_demand_percent;
      uint8_t new_demand = calculate_periodic_pid();
      if (new_demand != prev_demand && config_.home_id > 0 && config_.zone_id > 0 && config_.ib_mac_known) {
        ESP_LOGI(TAG, "[%s] Periodic PID updated demand %u%% -> %u%%, notifying Bridge",
                 config_.serial_no.c_str(), prev_demand, new_demand);
        std::string act_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/act";
        std::vector<uint8_t> act_tlv = protocol::build_z_act_tlv(new_demand);
        OutboundFrame act_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, act_path,
                                                            act_tlv.data(), act_tlv.size(), config_.ib_mac);
        if (!act_frame.empty()) {
          outbound_frames.push_back(std::move(act_frame));
          config_.last_act_tx_ts = now_s;
        }
      }
    }

    // Zone demand keepalive: physical zone leaders report h/{home}/z/{zone}/act at least every
    // ~20 min (observed max gap 26 min), so the server never holds a stale zone demand.
    if (config_.is_measuring_leader && config_.home_id > 0 && config_.zone_id > 0 && config_.ib_mac_known &&
        (config_.last_act_tx_ts == 0 || now_s < config_.last_act_tx_ts || now_s - config_.last_act_tx_ts >= 1200)) {
      std::string act_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/act";
      std::vector<uint8_t> act_tlv = protocol::build_z_act_tlv(config_.current_demand_percent);
      OutboundFrame act_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, act_path,
                                                          act_tlv.data(), act_tlv.size(), config_.ib_mac);
      if (!act_frame.empty()) {
        outbound_frames.push_back(std::move(act_frame));
        config_.last_act_tx_ts = now_s;
        ESP_LOGD(TAG, "[%s] Zone demand keepalive: PUT %s demand=%u%%", config_.serial_no.c_str(),
                 act_path.c_str(), config_.current_demand_percent);
      }
    }

    // Ensure valid session token: request via POST /auth/token if missing
    bool has_valid_token = false;
    if (config_.has_session_token) {
      for (size_t i = 0; i < 8; i++) {
        if (config_.session_token[i] != 0) {
          has_valid_token = true;
          break;
        }
      }
    }
    if (!has_valid_token && config_.ib_mac_known) {
      bool has_pending_token = false;
      for (const auto &p : config_.pending_cons) {
        if (p.path == "auth/token") {
          has_pending_token = true;
          break;
        }
      }
      if (!has_pending_token && (config_.last_token_req_ms == 0 || (now_ms - config_.last_token_req_ms >= 30000))) {
        config_.last_token_req_ms = now_ms;
        std::vector<uint8_t> tlv;
        protocol::append_tlv_string(tlv, 0x0260, config_.serial_no);
        uint8_t nonce[16];
        for (int i = 0; i < 16; i++) nonce[i] = (uint8_t)(esp_random() & 0xFF);
        protocol::append_tlv_bytes(tlv, TLV_CLIENT_NONCE, nonce, 16);

        ESP_LOGI(TAG, "[%s] Missing session token -> requesting via POST auth/token", config_.serial_no.c_str());
        OutboundFrame tok_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_POST, "auth/token",
                                                             tlv.data(), tlv.size(), config_.ib_mac);
        if (!tok_frame.empty()) outbound_frames.push_back(std::move(tok_frame));
      }
    }

    // Startup sync on boot / wake
    if (!config_.boot_sync_done && config_.ib_mac_known) {
      config_.boot_sync_done = true;
      std::string cfg_path = "d/" + config_.serial_no + "/config";
      ESP_LOGI(TAG, "[%s] Boot/wake: triggering startup device config sync -> GET %s",
               config_.serial_no.c_str(), cfg_path.c_str());
      OutboundFrame cfg_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET, cfg_path,
                                                           nullptr, 0, config_.ib_mac);
      if (!cfg_frame.empty()) outbound_frames.push_back(std::move(cfg_frame));
    }

    // Autonomous zone measurement heartbeat (~600s / 10m for measuring leader)
    // Suppressed when external telemetry feed is actively driving the device (within 1800s / 30m)
    bool external_active = (config_.last_external_telemetry_ts > 0 &&
                           (now_s >= config_.last_external_telemetry_ts) &&
                           (now_s - config_.last_external_telemetry_ts < 1800));


    // Autonomous z/p broadcast to Bridge coordinator (~600s / 10m)
    if (config_.is_measuring_leader && config_.ib_mac_known && !external_active) {
      if (config_.last_zp_tx_ts == 0) {
        config_.last_zp_tx_ts = now_s;
      } else if (now_s > config_.last_zp_tx_ts && (now_s - config_.last_zp_tx_ts >= 600)) {
        config_.last_zp_tx_ts = now_s;
        std::vector<uint8_t> z_tlv = protocol::build_z_p_tlv(config_.target_temp_celsius, config_.target_humidity_pct, config_.current_demand_percent);
        std::string zp_query = (config_.zone_id > 0) ? ("lid=" + std::to_string(config_.zone_id)) : "";
        OutboundFrame z_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, "z/p",
                                                          z_tlv.data(), z_tlv.size(), config_.ib_mac,
                                                          -1, 4, 0, 1800, zp_query);
        if (!z_frame.empty()) outbound_frames.push_back(std::move(z_frame));
      }
    }

    // Autonomous device sensor heartbeat (~1200s / 20m)
    if (config_.last_sen_tx_ts == 0) {
      config_.last_sen_tx_ts = now_s;
    } else if (now_s > config_.last_sen_tx_ts && (now_s - config_.last_sen_tx_ts >= 1200)) {
      config_.last_sen_tx_ts = now_s;
      config_.last_telemetry_ts = now_s;
      std::vector<uint8_t> tlv = protocol::build_d_sen_tlv(
          config_.target_temp_celsius, config_.target_humidity_pct,
          config_.target_battery_mv, config_.target_ambient_light, 0, 0);
      std::string path = "d/" + config_.serial_no + "/sen";
      OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, path,
                                                      tlv.data(), tlv.size(), config_.ib_mac);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));
    }

    // Hourly maintenance burst (every 3600s periodic sync)
    if (config_.last_fallback_push_ts == 0) {
      config_.last_fallback_push_ts = now_s;
    } else if (now_s > config_.last_fallback_push_ts && (now_s - config_.last_fallback_push_ts >= 3600)) {
      config_.last_fallback_push_ts = now_s;

      // 1. Config check: GET d/{serial}/config (0-byte payload)
      std::string cfg_path = "d/" + config_.serial_no + "/config";
      OutboundFrame cfg_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET, cfg_path,
                                                           nullptr, 0, config_.ib_mac);
      if (!cfg_frame.empty()) outbound_frames.push_back(std::move(cfg_frame));

      // 2. Actuator status: PUT d/{serial}/act (TLV 0x028c = 0x00)
      std::vector<uint8_t> act_tlv;
      protocol::append_tlv_u8(act_tlv, TLV_ACTUATOR_ACTIVE, 0);
      std::string act_path = "d/" + config_.serial_no + "/act";
      OutboundFrame act_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, act_path,
                                                           act_tlv.data(), act_tlv.size(), config_.ib_mac);
      if (!act_frame.empty()) outbound_frames.push_back(std::move(act_frame));

      // 3. Error status: PUT d/{serial}/err (TLV 0x01a3 = 0x00000000)
      std::vector<uint8_t> err_tlv;
      protocol::append_tlv_u32(err_tlv, 0x01a3, 0);
      std::string err_path = "d/" + config_.serial_no + "/err";
      OutboundFrame err_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, err_path,
                                                           err_tlv.data(), err_tlv.size(), config_.ib_mac);
      if (!err_frame.empty()) outbound_frames.push_back(std::move(err_frame));

      // 4. Device-level fallback: PUT d/{serial}/fallback (TLV 0x0182 = 0x00)
      std::vector<uint8_t> dev_fb_tlv;
      protocol::append_tlv_u8(dev_fb_tlv, TLV_DEVICE_FALLBACK_0182, 0x00);
      std::string dev_fb_path = "d/" + config_.serial_no + "/fallback";
      OutboundFrame dev_fb_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, dev_fb_path,
                                                             dev_fb_tlv.data(), dev_fb_tlv.size(), config_.ib_mac);
      if (!dev_fb_frame.empty()) outbound_frames.push_back(std::move(dev_fb_frame));
    }
    return;
  }

  // 2. Commissioning State: Discovery Phase (Broadcast RS every 2.5s)
  if (config_.state == STATE_PAIR_BROADCAST_RS) {
    if (now_ms - config_.last_pair_tx_time_ >= 2500) {
      config_.last_pair_tx_time_ = now_ms;
      config_.pair_tx_count_++;
      std::vector<uint8_t> rs_pt = protocol::build_router_solicitation(config_.mac_addr, nullptr);
      OutboundFrame frame = build_encrypted_icmp_frame(rs_pt, BROADCAST_MAC);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));

      if (config_.pair_tx_count_ >= 30) {
        config_.state = STATE_FAILED;
      }
    }
    return;
  }

  // 3. Unicast Phase: Unicast Echo Request (every 2.0s)
  if (config_.state == STATE_PAIR_UNICAST_RS) {
    if (now_ms - config_.last_pair_tx_time_ >= 2000) {
      config_.last_pair_tx_time_ = now_ms;
      config_.pair_tx_count_++;
      // Ping IB directly with ICMPv6 Echo Request
      std::vector<uint8_t> ping_body = {0x00, 0x01, 0x00, 0x01};
      std::vector<uint8_t> echo_pt = protocol::build_echo_request(0x1234, config_.pair_tx_count_,
                                                                 ping_body.data(), ping_body.size(),
                                                                 config_.mac_addr, config_.ib_mac,
                                                                 config_.frame_counter++);
      OutboundFrame frame = build_encrypted_icmp_frame(echo_pt, config_.ib_mac);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));

      if (config_.pair_tx_count_ >= 30) {
        config_.state = STATE_FAILED;
      }
    }
    return;
  }

  // 4. Pairing Phase: Send POST auth/token (every 2.5s)
  if (config_.state == STATE_PAIRING_TOKEN) {
    if (now_ms - config_.last_pair_tx_time_ >= 2500) {
      config_.last_pair_tx_time_ = now_ms;
      config_.pair_tx_count_++;

      // 0x0260 (serial string) + 0x0007 (16-byte nonce challenge)
      std::vector<uint8_t> tlv;
      protocol::append_tlv_string(tlv, 0x0260, config_.serial_no);
      uint8_t nonce[16];
      for (int i = 0; i < 16; i++) nonce[i] = (uint8_t)(esp_random() & 0xFF);
      protocol::append_tlv_bytes(tlv, TLV_CLIENT_NONCE, nonce, 16);

      OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_POST, "auth/token",
                                                              tlv.data(), tlv.size(), config_.ib_mac);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));

      if (config_.pair_tx_count_ >= 30) {
        config_.state = STATE_FAILED;
      }
    }
    return;
  }

  // 5. Onboarding states: handled by CON retransmission engine above.
  //    Each state emits its initial CON in the transition handler, then
  //    the retransmission engine handles retries. ACK receipt advances state.
}

void RUStateMachine::process_inbound_decrypted(const ParsedMac &mac, const uint8_t *decrypted, size_t len,
                                              std::vector<OutboundFrame> &outbound_frames,
                                              const uint8_t *rx_key) {
  if (!decrypted || len < 4) return;

  // 1. Check for ICMPv6
  ParsedICMPv6 icmp;
  if (protocol::parse_icmpv6(decrypted, len, icmp)) {
    if (icmp.type == ICMPV6_TYPE_ECHO_REQUEST) {
      // Immediate Echo Reply (129)
      uint32_t reply_fc = config_.frame_counter++;
      std::vector<uint8_t> reply_pt = protocol::build_echo_reply(icmp.identifier, icmp.sequence,
                                                                icmp.body.data(), icmp.body.size(),
                                                                config_.mac_addr, mac.src_mac,
                                                                reply_fc);
      OutboundFrame frame = build_encrypted_icmp_frame(reply_pt, mac.src_mac, rx_key);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));
      ESP_LOGI(TAG, "[%s] RX ICMPv6 Echo Request (id=0x%04X, seq=%u) -> TX Echo Reply (fc=%lu)",
               config_.serial_no.c_str(), icmp.identifier, icmp.sequence, (unsigned long)reply_fc);
      uint32_t now_s = (uint32_t)(esp_timer_get_time() / 1000000ULL);
      config_.last_telemetry_ts = now_s;
    } else if (icmp.type == ICMPV6_TYPE_ECHO_REPLY) {
      ESP_LOGI(TAG, "[%s] RX ICMPv6 Echo Reply (id=0x%04X, seq=%u)",
               config_.serial_no.c_str(), icmp.identifier, icmp.sequence);
      if (config_.state == STATE_PAIR_UNICAST_RS) {
        config_.state = STATE_PAIRING_TOKEN;
        config_.pair_tx_count_ = 0;
        config_.last_pair_tx_time_ = 0;
        ESP_LOGI(TAG, "[%s] Echo Reply confirmed by IB -> Moving to STATE_PAIRING_TOKEN", config_.serial_no.c_str());
      }
    } else if (icmp.type == ICMPV6_TYPE_ROUTER_ADVERT) {
      ESP_LOGI(TAG, "[%s] RX ICMPv6 Router Advertisement", config_.serial_no.c_str());
      if (config_.state == STATE_PAIR_BROADCAST_RS) {
        std::memcpy(config_.ib_mac, mac.src_mac, 8);
        config_.ib_mac_known = true;
        config_.state = STATE_PAIR_UNICAST_RS;
        config_.pair_tx_count_ = 0;
        config_.last_pair_tx_time_ = 0;
        ESP_LOGI(TAG, "[%s] Moving to STATE_PAIR_UNICAST_RS", config_.serial_no.c_str());
      }
    } else if (icmp.type == ICMPV6_TYPE_NEIGHBOR_SOLICIT) {
      // Immediate Solicited Neighbor Advertisement (136)
      bool target_matches = false;
      const uint8_t *solicited_target = nullptr;
      if (icmp.body.size() >= 20) {
        solicited_target = icmp.body.data() + 4;
        uint8_t our_ip[16];
        protocol::mac_to_ipv6(config_.mac_addr, our_ip);
        // Check link-local (fe80::) or global (aaaa::) matching our 8-byte EUI-64
        bool eui64_match = (std::memcmp(solicited_target + 8, our_ip + 8, 8) == 0);
        uint16_t target_short = (solicited_target[14] << 8) | solicited_target[15];
        bool short_match = (config_.short_addr != 0 && config_.short_addr == target_short);
        target_matches = eui64_match || short_match;
      } else {
        target_matches = !mac.is_broadcast;
      }
      if (target_matches) {
        std::vector<uint8_t> na_pt = protocol::build_neighbor_advertisement(config_.mac_addr, mac.src_mac, true,
                                                                            config_.frame_counter++, solicited_target);
        OutboundFrame frame = build_encrypted_icmp_frame(na_pt, mac.src_mac, rx_key);
        if (!frame.empty()) outbound_frames.push_back(std::move(frame));
        ESP_LOGI(TAG, "[%s] RX ICMPv6 Neighbor Solicitation for our IP -> Emitted Solicited NA (flags=0x60)",
                 config_.serial_no.c_str());
        uint32_t now_s = (uint32_t)(esp_timer_get_time() / 1000000ULL);
        config_.last_telemetry_ts = now_s;
      } else {
        uint16_t target_short = (icmp.body.size() >= 20) ? ((icmp.body[18] << 8) | icmp.body[19]) : 0;
        ESP_LOGD(TAG, "[%s] RX ICMPv6 Neighbor Solicitation for target short=0x%04X (not us) -> Ignored",
                 config_.serial_no.c_str(), target_short);
      }
    } else {
      ESP_LOGD(TAG, "[%s] RX ICMPv6 type=%u code=%u", config_.serial_no.c_str(), icmp.type, icmp.code);
    }
    return;
  }

  // 2. Check for 6LoWPAN Fragmentation (FRAG1 / FRAGN RFC 4944)
  // Tado inner framing has prefix [c5 1b 00 04] + 4B FC, so fragment dispatch is at decrypted[8].
  // Direct framing has dispatch at decrypted[3].
  uint8_t frag_disp = 0;
  if (len >= 12 && decrypted[3] == 0x04) {
    frag_disp = decrypted[8];
  } else if (len >= 7 && (((decrypted[3] & 0xF8) == 0xC0) || ((decrypted[3] & 0xF8) == 0xE0))) {
    frag_disp = decrypted[3];
  }
  if ((frag_disp & 0xF8) == 0xC0 || (frag_disp & 0xF8) == 0xE0) {
    handle_fragment(mac, decrypted, len, outbound_frames, rx_key);
    return;
  }

  // Drop overheard downlink repetitions originated by self (e.g. Bridge forwarding our frame to VA)
  if (len >= 20 && decrypted[3] == 0x04 && decrypted[8] == 0x7C) {
    uint8_t self_iid[8];
    self_iid[0] = config_.mac_addr[7] ^ 0x02;
    for (int i = 1; i < 8; i++) self_iid[i] = config_.mac_addr[7 - i];
    if (std::memcmp(decrypted + 12, self_iid, 8) == 0) {
      return;
    }
  }

  // 3. Check for CoAP
  uint16_t src_port = 5683, dst_port = 5683;
  uint8_t mesh_peer_mac[8]{0};
  int coap_off = protocol::find_coap_offset(decrypted, len, &src_port, &dst_port, mesh_peer_mac);
  if (coap_off != -1) {
    ParsedCoAP coap = protocol::parse_coap(decrypted + coap_off, len - coap_off);
    if (coap.ok) {
      bool has_peer = false;
      for (int i = 0; i < 8; i++) {
        if (mesh_peer_mac[i] != 0) { has_peer = true; break; }
      }
      if (has_peer) {
        coap.is_mesh_routed = true;
        std::memcpy(coap.mesh_peer_mac, mesh_peer_mac, 8);
      }
      if (is_mac_acked_request(coap.mid)) {
        return;
      }
      coap.src_port = src_port;
      coap.dst_port = dst_port;
      if (coap.uri_path.empty()) {
        coap.uri_path = lookup_outbound_path(coap.mid);
      }
      uint32_t rx_fc = (len >= 8 && decrypted[3] == 0x04) ?
                       (decrypted[4] | ((uint32_t)decrypted[5] << 8) | ((uint32_t)decrypted[6] << 16) | ((uint32_t)decrypted[7] << 24)) : 0;
      if (rx_fc > 0) {
        ESP_LOGI(TAG, "[%s] RX CoAP seq=%u fc=%lu type=%u code=%u.%02u mid=0x%04X path='%s' (payload=%uB)",
                 config_.serial_no.c_str(), mac.seq, (unsigned long)rx_fc, coap.type, coap.code >> 5, coap.code & 0x1F,
                 coap.mid, coap.uri_path.c_str(), (unsigned)coap.payload.size());
      } else {
        ESP_LOGI(TAG, "[%s] RX CoAP seq=%u type=%u code=%u.%02u mid=0x%04X path='%s' (payload=%uB)",
                 config_.serial_no.c_str(), mac.seq, coap.type, coap.code >> 5, coap.code & 0x1F,
                 coap.mid, coap.uri_path.c_str(), (unsigned)coap.payload.size());
      }
      handle_coap_message(coap, mac, outbound_frames, rx_key);
      return;
    }
  }

  // 4. Unrecognized or unparsed payload
  char hex_buf[180];
  size_t hlen = 0;
  for (size_t i = 0; i < len && hlen + 4 < sizeof(hex_buf); i++) {
    hlen += snprintf(hex_buf + hlen, sizeof(hex_buf) - hlen, "%02X ", decrypted[i]);
  }
  ESP_LOGD(TAG, "[%s] RX Decrypted frame unhandled (len=%u): %s",
           config_.serial_no.c_str(), (unsigned)len, hex_buf);
}

void RUStateMachine::handle_fragment(const ParsedMac &mac, const uint8_t *decrypted, size_t len,
                                     std::vector<OutboundFrame> &outbound_frames,
                                     const uint8_t *rx_key) {
  size_t frag_hdr_off = 0;
  if (len >= 12 && decrypted[3] == 0x04) {
    frag_hdr_off = 8;
  } else if (len >= 7) {
    frag_hdr_off = 3;
  } else {
    return;
  }

  uint8_t disp = decrypted[frag_hdr_off];
  bool is_frag1 = ((disp & 0xF8) == 0xC0);
  bool is_fragn = ((disp & 0xF8) == 0xE0);

  if (!is_frag1 && !is_fragn) return;

  uint16_t datagram_size = ((disp & 0x07) << 8) | decrypted[frag_hdr_off + 1];
  uint16_t datagram_tag = ((uint16_t)decrypted[frag_hdr_off + 2] << 8) | decrypted[frag_hdr_off + 3];
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);

  // Reset reassembly buffer on new tag or after timeout
  if (fragment_reassembly_.active) {
    uint32_t elapsed = (now_ms >= fragment_reassembly_.timestamp_ms) ?
                       (now_ms - fragment_reassembly_.timestamp_ms) : 0;
    if (fragment_reassembly_.tag != datagram_tag || elapsed > 120000) {
      fragment_reassembly_ = SixLoWPANReassembly{};
    }
  }

  if (!fragment_reassembly_.active) {
    fragment_reassembly_.active = true;
    fragment_reassembly_.tag = datagram_tag;
    fragment_reassembly_.uncompressed_size = datagram_size;
    fragment_reassembly_.expansion = 40; // Default fallback
    fragment_reassembly_.compressed_size = (datagram_size > 40) ? (datagram_size - 40) : datagram_size;
    fragment_reassembly_.has_exact_expansion = false;
    fragment_reassembly_.timestamp_ms = now_ms;
    fragment_reassembly_.fc = (frag_hdr_off >= 8) ?
                              (decrypted[4] | ((uint32_t)decrypted[5] << 8) | ((uint32_t)decrypted[6] << 16) | ((uint32_t)decrypted[7] << 24)) : 0;
    if (frag_hdr_off >= 8) {
      fragment_reassembly_.tado_prefix.assign(decrypted, decrypted + 8);
    }
  }
  fragment_reassembly_.timestamp_ms = now_ms;

  if (is_frag1) {
    if (len < frag_hdr_off + 4) return;
    size_t slice_payload_off = frag_hdr_off + 4;
    size_t slice_len = len - slice_payload_off;

    // Determine 6LoWPAN header expansion dynamically (RFC 4944 / RFC 6282).
    int coap_off = protocol::find_coap_offset(decrypted, len);
    if (coap_off != -1 && (size_t)coap_off >= slice_payload_off) {
      size_t comp_hdr_len = (size_t)coap_off - slice_payload_off;
      if (comp_hdr_len <= 48) {
        fragment_reassembly_.expansion = 48 - (uint16_t)comp_hdr_len;
        fragment_reassembly_.has_exact_expansion = true;
        fragment_reassembly_.compressed_size = (datagram_size > fragment_reassembly_.expansion) ?
                                               (datagram_size - fragment_reassembly_.expansion) : datagram_size;
      }
    }

    // Save or replace FRAG1 slice
    bool replaced = false;
    for (auto &s : fragment_reassembly_.slices) {
      if (s.is_frag1) {
        s.data.assign(decrypted + slice_payload_off, decrypted + len);
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      SixLoWPANFragmentSlice s;
      s.is_frag1 = true;
      s.uncompressed_offset = 0;
      s.data.assign(decrypted + slice_payload_off, decrypted + len);
      fragment_reassembly_.slices.push_back(std::move(s));
    }

    ESP_LOGD(TAG, "[%s] RX 6LoWPAN FRAG1 (uncomp=%u, comp=%u, exp=%u, tag=0x%04X, slice_len=%u)",
             config_.serial_no.c_str(), datagram_size, fragment_reassembly_.compressed_size,
             fragment_reassembly_.expansion, datagram_tag, (unsigned)slice_len);
  } else {
    // FRAGN
    if (len < frag_hdr_off + 5) return;
    size_t uncompressed_offset = (size_t)decrypted[frag_hdr_off + 4] * 8;
    size_t slice_payload_off = frag_hdr_off + 5;
    size_t slice_len = len - slice_payload_off;

    size_t comp_off = (uncompressed_offset >= fragment_reassembly_.expansion) ?
                      (uncompressed_offset - fragment_reassembly_.expansion) : 0;

    // Save or replace FRAGN slice
    bool replaced = false;
    for (auto &s : fragment_reassembly_.slices) {
      if (!s.is_frag1 && s.uncompressed_offset == uncompressed_offset) {
        s.data.assign(decrypted + slice_payload_off, decrypted + len);
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      SixLoWPANFragmentSlice s;
      s.is_frag1 = false;
      s.uncompressed_offset = uncompressed_offset;
      s.data.assign(decrypted + slice_payload_off, decrypted + len);
      fragment_reassembly_.slices.push_back(std::move(s));
    }

    ESP_LOGD(TAG, "[%s] RX 6LoWPAN FRAGN (uncomp_off=%u -> comp_off=%u, slice_len=%u, tag=0x%04X)",
             config_.serial_no.c_str(), (unsigned)uncompressed_offset, (unsigned)comp_off,
             (unsigned)slice_len, datagram_tag);
  }

  // Check completeness across all received slices (matching checkComplete in reassembler.js)
  std::map<size_t, std::vector<uint8_t>> pieces_by_offset;
  size_t lowest_fragn_comp_off = (size_t)-1;

  for (const auto &s : fragment_reassembly_.slices) {
    if (!s.is_frag1) {
      size_t comp_off = (s.uncompressed_offset >= fragment_reassembly_.expansion) ?
                        (s.uncompressed_offset - fragment_reassembly_.expansion) : 0;
      if (comp_off < lowest_fragn_comp_off) lowest_fragn_comp_off = comp_off;
      pieces_by_offset[comp_off] = s.data;
    }
  }

  for (const auto &s : fragment_reassembly_.slices) {
    if (s.is_frag1) {
      std::vector<uint8_t> frag1_data = s.data;
      // Trim FRAG1 if it overlapped into FRAGN offset (discarding frame CRC/padding)
      if (lowest_fragn_comp_off != (size_t)-1 && frag1_data.size() > lowest_fragn_comp_off) {
        frag1_data.resize(lowest_fragn_comp_off);
      }
      pieces_by_offset[0] = std::move(frag1_data);
    }
  }

  size_t current_offset = 0;
  std::vector<uint8_t> complete_payload;
  for (const auto &pair : pieces_by_offset) {
    size_t offset = pair.first;
    const auto &data = pair.second;
    size_t end = offset + data.size();

    if (offset <= current_offset && end > current_offset) {
      size_t skip = current_offset - offset;
      complete_payload.insert(complete_payload.end(), data.begin() + skip, data.end());
      current_offset = end;
    } else if (end <= current_offset) {
      continue;
    } else {
      // Gap detected, waiting for missing slice
      break;
    }
  }

  size_t target_size = fragment_reassembly_.compressed_size;
  if (current_offset >= target_size && !complete_payload.empty()) {
    if (complete_payload.size() > target_size) {
      complete_payload.resize(target_size);
    }
    ESP_LOGD(TAG, "[%s] 6LoWPAN Datagram reassembly complete (size=%u, tag=0x%04X) -> Processing payload",
             config_.serial_no.c_str(), (unsigned)target_size, fragment_reassembly_.tag);

    std::vector<uint8_t> full_decrypted;
    if (!fragment_reassembly_.tado_prefix.empty()) {
      full_decrypted = fragment_reassembly_.tado_prefix;
    } else {
      full_decrypted = {0xC5, 0x1B, 0x00, 0x04};
      uint32_t fc = fragment_reassembly_.fc;
      full_decrypted.push_back(fc & 0xFF);
      full_decrypted.push_back((fc >> 8) & 0xFF);
      full_decrypted.push_back((fc >> 16) & 0xFF);
      full_decrypted.push_back((fc >> 24) & 0xFF);
    }
    full_decrypted.insert(full_decrypted.end(), complete_payload.begin(), complete_payload.end());

    // Reset reassembly state before processing reassembled datagram
    fragment_reassembly_ = SixLoWPANReassembly{};

    process_inbound_decrypted(mac, full_decrypted.data(), full_decrypted.size(), outbound_frames, rx_key);
  }
}

void RUStateMachine::process_csl_strobe(uint8_t strobe_seq, uint16_t pan_id, uint16_t dst_short, uint16_t countdown,
                                      std::vector<OutboundFrame> &outbound_frames) {
  if (config_.state != STATE_OPERATIONAL) return;
  if (config_.short_addr != dst_short) return;

  // Immediate CSL Data Poll (debounced to 1 poll per 500ms window)
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
  if (now_ms - config_.last_csl_poll_time_ >= 500) {
    config_.last_csl_poll_time_ = now_ms;
    // For Tado CSL Data Poll, the wire PAN ID in bytes [3..4] is the device's short address (dst_short)
    std::vector<uint8_t> poll = protocol::build_csl_data_poll(strobe_seq, dst_short,
                                                             config_.mac_addr, dst_short);
    outbound_frames.emplace_back(poll);
    ESP_LOGD(TAG, "[%s] CSL beacon detected (countdown=%u). Emitted immediate CSL Data Poll",
             config_.serial_no.c_str(), countdown);
  }
}

void RUStateMachine::track_outbound_response(uint8_t seq, uint16_t mid) {
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
  if (pending_response_acks_.size() >= 16) {
    pending_response_acks_.erase(pending_response_acks_.begin());
  }
  pending_response_acks_.push_back({seq, mid, now_ms});
}

void RUStateMachine::record_mac_acked_mid(uint16_t mid) {
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
  if (mac_acked_requests_.size() >= 16) {
    mac_acked_requests_.erase(mac_acked_requests_.begin());
  }
  mac_acked_requests_.push_back({mid, now_ms});
}

bool RUStateMachine::is_mac_acked_request(uint16_t mid) const {
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
  for (const auto &item : mac_acked_requests_) {
    if (item.mid == mid && (now_ms - item.timestamp_ms < 60000)) {
      return true;
    }
  }
  return false;
}

void RUStateMachine::record_inbound_con(uint16_t mid) {
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
  if (inbound_con_history_.size() >= 32) {
    inbound_con_history_.erase(inbound_con_history_.begin());
  }
  inbound_con_history_.push_back({mid, now_ms});
}

bool RUStateMachine::is_inbound_con_duplicate(uint16_t mid) const {
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
  for (const auto &item : inbound_con_history_) {
    if (item.mid == mid && (now_ms - item.timestamp_ms < 60000)) {
      return true;
    }
  }
  return false;
}

void RUStateMachine::handle_mac_ack(uint8_t seq) {
  for (auto it = config_.pending_cons.begin(); it != config_.pending_cons.end(); ) {
    if (it->seq == seq) {
      if (config_.state == STATE_OPERATIONAL) {
        ESP_LOGD(TAG, "[%s] MAC ACK received for operational CON MID=0x%04X seq=%u -> completed",
                 config_.serial_no.c_str(), it->mid, seq);
        it = config_.pending_cons.erase(it);
        return;
      } else {
        ESP_LOGD(TAG, "[%s] MAC ACK received for onboarding CON MID=0x%04X seq=%u -> delivery confirmed",
                 config_.serial_no.c_str(), it->mid, seq);
        it->mac_confirmed = true;
        ++it;
        return;
      }
    } else {
      ++it;
    }
  }

  // Check pending responses to inbound requests
  for (auto it = pending_response_acks_.begin(); it != pending_response_acks_.end(); ) {
    if (it->seq == seq) {
      ESP_LOGD(TAG, "[%s] MAC ACK received for response to MID=0x%04X seq=%u -> delivery confirmed",
               config_.serial_no.c_str(), it->mid, seq);
      record_mac_acked_mid(it->mid);
      it = pending_response_acks_.erase(it);
      return;
    } else {
      ++it;
    }
  }
}


void RUStateMachine::handle_coap_message(const ParsedCoAP &coap, const ParsedMac &mac,
                                         std::vector<OutboundFrame> &outbound_frames,
                                         const uint8_t *rx_key) {
  // ACK matching: cancel pending CON on any ACK/response matching MID
  if (coap.type == COAP_TYPE_ACK || coap.code >= 0x40) {
    for (auto it = config_.pending_cons.begin(); it != config_.pending_cons.end(); ++it) {
      if (it->mid == coap.mid) {
        ESP_LOGI(TAG, "[%s] ACK received for CON MID=0x%04X path='%s' (state=%d)",
                 config_.serial_no.c_str(), coap.mid, coap.uri_path.c_str(), config_.state);
        record_mac_acked_mid(coap.mid);
        config_.pending_cons.erase(it);
        break;
      }
    }
  }

  bool is_con_dup = (coap.type == COAP_TYPE_CON && is_inbound_con_duplicate(coap.mid));
  if (coap.type == COAP_TYPE_CON) {
    record_inbound_con(coap.mid);
  }

  // Case 1: Inbound POST /d/pair (Bridge pushing network credentials)
  if (coap.code == COAP_CODE_POST && coap.uri_path == "d/pair") {
    // Learn IB MAC from the bridge
    std::memcpy(config_.ib_mac, mac.src_mac, 8);
    config_.ib_mac_known = true;

    // Use 1-byte TLV parser with fallback to 2-byte
    auto tlvs = protocol::parse_tlvs_1byte(coap.payload.data(), coap.payload.size());
    if (tlvs.empty()) {
      tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
    }
    for (const auto &t : tlvs) {
      if ((t.tag == TLV_PAIRING_RAW_OP_KEY || t.tag == 0x0012 || t.tag == 0x12) && t.value.size() == 16) {
        // Plaintext operational key push (TLV 0x12)
        std::memcpy(config_.op_key, t.value.data(), 16);
        config_.has_op_key = true;
        ESP_LOGI(TAG, "[%s] Received plaintext OP_KEY from POST /d/pair (tag=0x%02X)",
                 config_.serial_no.c_str(), (uint8_t)t.tag);
      } else if ((t.tag == 0x0007 || t.tag == 0x07 || t.tag == TLV_REPORTED_RF_KEY) && t.value.size() == 16) {
        // Encrypted operational key push with factory key (TLV 0x07 via AES-128-ECB)
        if (config_.has_factory_key) {
          protocol::decrypt_aes128_ecb(t.value.data(), config_.factory_key, config_.op_key);
          config_.has_op_key = true;
          ESP_LOGI(TAG, "[%s] Decrypted OP_KEY from POST /d/pair using factory key", config_.serial_no.c_str());
        } else {
          std::memcpy(config_.op_key, t.value.data(), 16);
          config_.has_op_key = true;
        }
      }
    }

    // Reply with 2.04 Changed ACK using the key that encrypted the request
    std::vector<uint8_t> ack_coap = protocol::build_coap_ack(coap.mid, COAP_CODE_CHANGED,
                                                            coap.token.data(), coap.token.size());
    std::vector<uint8_t> pt = protocol::encapsulate_6lowpan_udp(ack_coap.data(), ack_coap.size(),
                                                               config_.mac_addr, mac.src_mac,
                                                               coap.dst_port, coap.src_port,
                                                               0x7E, config_.frame_counter++);
    OutboundFrame frame = build_encrypted_icmp_frame(pt, mac.src_mac, rx_key);
    if (!frame.empty()) {
      track_outbound_response(frame.seq, coap.mid);
      outbound_frames.push_back(std::move(frame));
      ESP_LOGI(TAG, "[%s] TX CoAP ACK seq=%u fc=%lu code=2.04 mid=0x%04X path='d/pair'",
               config_.serial_no.c_str(), frame.seq, (unsigned long)frame.fc, coap.mid);
    }

    // Re-entry guard: If already onboarding or operational, do NOT restart onboarding
    if (config_.state >= STATE_ONBOARD_FW_STATE) {
      ESP_LOGI(TAG, "[%s] Retransmitted 2.04 ACK for duplicate POST /d/pair (state=%d)",
               config_.serial_no.c_str(), config_.state);
      return;
    }

    // Option 2048 on POST /d/pair is not a session token: fw/state sent with it
    // is answered 4.01. Run auth/token, and drop requests still encrypted with
    // the pairing key so the next one uses the operational key.
    config_.has_session_token = false;
    std::memset(config_.session_token, 0, 8);
    config_.pending_cons.clear();
    config_.state = STATE_PAIRING_TOKEN;
    config_.pair_tx_count_ = 0;
    config_.last_pair_tx_time_ = 0;
    ESP_LOGI(TAG, "[%s] Received POST /d/pair with op_key. Moving to STATE_PAIRING_TOKEN", config_.serial_no.c_str());
    return;
  }

  if (coap.code == 0x80 && coap.uri_path == "auth/token") {
    ESP_LOGW(TAG, "[%s] Bridge rejected POST auth/token with 4.00 (payload %uB)",
             config_.serial_no.c_str(), (unsigned) coap.payload.size());
  }

  // Case 2: Inbound 2.05 Content response (e.g. session token for /auth/token)
  if (coap.code == COAP_CODE_CONTENT) {
    std::string out_path = lookup_outbound_path(coap.mid);
    bool is_auth_token_resp = (config_.state == STATE_PAIRING_TOKEN ||
                               out_path == "auth/token" ||
                               coap.uri_path == "auth/token");
    if (is_auth_token_resp) {
      bool got_token = false;
      // Check Option 2048 (COAP_OPT_SESSION_TOKEN)
      for (const auto &opt : coap.options) {
        if (opt.num == COAP_OPT_SESSION_TOKEN && opt.value.size() >= 4) {
          size_t tok_len = std::min((size_t)8, opt.value.size());
          std::memset(config_.session_token, 0, 8);
          std::memcpy(config_.session_token, opt.value.data(), tok_len);
          config_.has_session_token = true;
          got_token = true;
          break;
        }
      }
      if (!got_token) {
        auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
        for (const auto &t : tlvs) {
          if (t.tag == 0x025E && t.value.size() >= 4) { // Session Token (TLV 0x025E)
            size_t tok_len = std::min((size_t)8, t.value.size());
            std::memset(config_.session_token, 0, 8);
            std::memcpy(config_.session_token, t.value.data(), tok_len);
            config_.has_session_token = true;
            got_token = true;
            break;
          }
        }
      }

      if (got_token) {
        ESP_LOGI(TAG, "[%s] Acquired session token: %02X%02X%02X%02X%02X%02X%02X%02X",
                 config_.serial_no.c_str(),
                 config_.session_token[0], config_.session_token[1],
                 config_.session_token[2], config_.session_token[3],
                 config_.session_token[4], config_.session_token[5],
                 config_.session_token[6], config_.session_token[7]);
        if (config_.state == STATE_PAIRING_TOKEN) {
          begin_onboarding(outbound_frames);
        }
      }
    }
    // Handle GET /d/{serial}/config response (during onboarding or operational sync)
    if (config_.state == STATE_ONBOARD_CONFIG ||
        (coap.uri_path.find("/config") != std::string::npos && coap.uri_path.rfind("d/", 0) == 0)) {
      auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
      for (const auto &t : tlvs) {
        if (t.tag == TLV_ZONE_BINDING_015E && t.value.size() >= 2) {
          config_.zone_role = t.value[0];
          config_.zone_id = t.value[1];
          config_.is_measuring_leader = (config_.zone_id != 0 && ((config_.zone_role & 0x08) != 0));
        } else if (t.tag == TLV_HOME_ID_015C && t.value.size() >= 4) {
          config_.home_id = ((uint32_t)t.value[0] << 24) | ((uint32_t)t.value[1] << 16) |
                            ((uint32_t)t.value[2] << 8) | (uint32_t)t.value[3];
        } else if (t.tag == TLV_TEMPERATURE_OFFSET_0140 && t.value.size() >= 2) {
          config_.temp_offset_raw = (int16_t)((t.value[0] << 8) | t.value[1]);
        }
      }
      if (config_.state == STATE_ONBOARD_CONFIG) {
        advance_onboarding(outbound_frames);
      } else if (config_.home_id > 0 && config_.zone_id > 0) {
        config_.zone_config_block = 0;
        std::string z_cfg_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/config";
        ESP_LOGI(TAG, "[%s] Operational sync: device config received -> requesting %s (block 0)",
                 config_.serial_no.c_str(), z_cfg_path.c_str());
        OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET,
                                                        z_cfg_path,
                                                        nullptr, 0, config_.ib_mac,
                                                        0, 3);
        if (!frame.empty()) outbound_frames.push_back(std::move(frame));
      }
      return;
    }

    // Handle incoming zone config response blocks
    if (coap.code == COAP_CODE_CONTENT && coap.uri_path.find("/config") != std::string::npos &&
        (coap.uri_path.rfind("h/", 0) == 0 || coap.uri_path.rfind("z/", 0) == 0)) {
      bool has_block2 = false;
      uint32_t b2_num = 0;
      bool b2_more = false;
      uint8_t b2_szx = 3;
      for (const auto &opt : coap.options) {
        if (opt.num == COAP_OPT_BLOCK2 && !opt.value.empty()) {
          has_block2 = true;
          uint32_t b2_val = 0;
          for (uint8_t b : opt.value) b2_val = (b2_val << 8) | b;
          b2_num = b2_val >> 4;
          b2_more = (b2_val >> 3) & 1;
          b2_szx = b2_val & 7;
          break;
        }
      }

      if (!coap.payload.empty()) {
        auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
        for (const auto &t : tlvs) {
          if (t.tag == TLV_ZONE_PEER_URL_P_8400 || t.tag == TLV_EXTUI_TARGET_URL_P) {
            std::string url((const char *)t.value.data(), t.value.size());
            config_.target_url_p = url;
            if (protocol::parse_mac_from_coap_url(url, config_.peer_va_mac)) {
              config_.peer_va_known = true;
              ESP_LOGI(TAG, "[%s] Extracted peer VA MAC from zone config: %02X:%02X:%02X:%02X:%02X:%02X:%02X:%02X",
                       config_.serial_no.c_str(),
                       config_.peer_va_mac[7], config_.peer_va_mac[6], config_.peer_va_mac[5], config_.peer_va_mac[4],
                       config_.peer_va_mac[3], config_.peer_va_mac[2], config_.peer_va_mac[1], config_.peer_va_mac[0]);
            }
          } else if (t.tag == TLV_ZONE_PID_KP_6080 && t.value.size() >= 2) {
            config_.pid_kp_raw = (uint16_t)((t.value[0] << 8) | t.value[1]);
            ESP_LOGI(TAG, "[%s] Extracted PID Kp from zone config: %u (%.2f)",
                     config_.serial_no.c_str(), config_.pid_kp_raw, config_.pid_kp_raw / 100.0f);
          } else if (t.tag == TLV_ZONE_PID_KI_60A0 && t.value.size() >= 2) {
            config_.pid_ki_raw = (uint16_t)((t.value[0] << 8) | t.value[1]);
            ESP_LOGI(TAG, "[%s] Extracted PID Ki from zone config: %u (%.2f)",
                     config_.serial_no.c_str(), config_.pid_ki_raw, config_.pid_ki_raw / 100.0f);
          } else if (t.tag == TLV_ZONE_PID_KD_60C0 && t.value.size() >= 2) {
            config_.pid_kd_raw = (uint16_t)((t.value[0] << 8) | t.value[1]);
            ESP_LOGI(TAG, "[%s] Extracted PID Kd from zone config: %u (%.2f)",
                     config_.serial_no.c_str(), config_.pid_kd_raw, config_.pid_kd_raw / 100.0f);
          }
        }
      }

      if (has_block2 && b2_more) {
        config_.zone_config_block = b2_num + 1;
        std::string z_cfg_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/config";
        ESP_LOGI(TAG, "[%s] Zone config block %lu received (more=1) -> requesting block %lu",
                 config_.serial_no.c_str(), (unsigned long)b2_num, (unsigned long)config_.zone_config_block);
        OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET,
                                                        z_cfg_path,
                                                        nullptr, 0, config_.ib_mac,
                                                        config_.zone_config_block, b2_szx);
        if (!frame.empty()) outbound_frames.push_back(std::move(frame));
        return;
      } else {
        ESP_LOGI(TAG, "[%s] Zone config complete (last block %lu) -> requesting zone state", config_.serial_no.c_str(), (unsigned long)b2_num);
        if (config_.home_id > 0 && config_.zone_id > 0 && config_.ib_mac_known) {
          std::string zs_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/s";
          OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET,
                                                          zs_path,
                                                          nullptr, 0, config_.ib_mac);
          if (!frame.empty()) outbound_frames.push_back(std::move(frame));
        }
        if (config_.state == STATE_ONBOARD_ZONE_CONFIG) {
          advance_onboarding(outbound_frames);
          return;
        }
      }
    }

    // Handle incoming zone state response (e.g. GET h/{home_id}/z/{zone_id}/s or z/s)
    if (coap.code == COAP_CODE_CONTENT &&
        (out_path.find("/s") != std::string::npos || coap.uri_path.find("/s") != std::string::npos ||
         out_path == "z/s" || coap.uri_path == "z/s")) {
      auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
      float sp_schedule = -1.0f;
      float sp_overlay = -1.0f;
      for (const auto &t : tlvs) {
        if (t.tag == TLV_ZONE_TARGET_TEMP_6200 && t.value.size() >= 2) {
          int16_t raw_sp = (int16_t)((t.value[0] << 8) | t.value[1]);
          sp_schedule = raw_sp / 100.0f;
        } else if (t.tag == TLV_ZONE_OVERLAY_TEMP_6280 && t.value.size() >= 2) {
          int16_t raw_sp = (int16_t)((t.value[0] << 8) | t.value[1]);
          sp_overlay = raw_sp / 100.0f;
        } else if (t.tag == TLV_ZONE_OVERLAY_MODE_6240 && t.value.size() >= 1) {
          config_.zone_mode = t.value[0];
        }
      }
      if (config_.zone_mode > 0 && sp_overlay >= 0.0f) {
        config_.setpoint_temp_celsius = sp_overlay;
      } else if (sp_schedule >= 0.0f) {
        config_.setpoint_temp_celsius = sp_schedule;
      }
      ESP_LOGI(TAG, "[%s] Zone state received from bridge: mode=%d setpoint=%.2fC",
               config_.serial_no.c_str(), config_.zone_mode, config_.setpoint_temp_celsius);
      return;
    }
    return;
  }

  // Case 3: ACK for onboarding CON requests
  if (coap.type == COAP_TYPE_ACK && (coap.code == COAP_CODE_CHANGED || coap.code == COAP_CODE_EMPTY)) {
    if (config_.state >= STATE_ONBOARD_FW_STATE && config_.state <= STATE_ONBOARD_SEN) {
      advance_onboarding(outbound_frames);
      return;
    }
  }

  // Case 4: Inbound GET /time or /t
  if (coap.code == COAP_CODE_GET && (coap.uri_path == "time" || coap.uri_path == "t")) {
    uint32_t now_s = (uint32_t)(esp_timer_get_time() / 1000000ULL);
    std::vector<uint8_t> time_tlv;
    protocol::append_tlv_u32(time_tlv, TLV_TIME_UTC, now_s);
    protocol::append_tlv_s16(time_tlv, TLV_TIME_TZ_OFFSET, 60); // UTC+1 (60 min)
    emit_coap_ack_response(COAP_CODE_CONTENT, coap, mac, rx_key, time_tlv.data(), time_tlv.size(), outbound_frames);
    return;
  }

  // Case 5: Inbound PUT /d/lock (Child Lock)
  if (coap.code == COAP_CODE_PUT && (coap.uri_path == "d/lock" || coap.uri_path.find("/lock") != std::string::npos)) {
    auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
    for (const auto &t : tlvs) {
      if (t.tag == TLV_CHILD_LOCK && !t.value.empty()) {
        config_.child_lock = (t.value[0] != 0);
      }
    }
    emit_coap_ack_response(COAP_CODE_CHANGED, coap, mac, rx_key, nullptr, 0, outbound_frames);
    return;
  }

  // Case 6: Inbound GET /d/info (Device Info Query)
  if (coap.code == COAP_CODE_GET && (coap.uri_path == "d/info" || coap.uri_path.find("/info") != std::string::npos)) {
    std::vector<uint8_t> info_tlv = protocol::build_d_info_tlv(config_.serial_no, 13762);
    emit_coap_ack_response(COAP_CODE_CONTENT, coap, mac, rx_key, info_tlv.data(), info_tlv.size(), outbound_frames);
    ESP_LOGI(TAG, "[%s] TX CoAP ACK code=2.05 mid=0x%04X path='d/info' (payload=%zuB)",
             config_.serial_no.c_str(), coap.mid, info_tlv.size());
    return;
  }

  // Case 6a: Inbound PUT /d/identify (Device Identify)
  if (coap.code == COAP_CODE_PUT && (coap.uri_path == "d/identify" || coap.uri_path.find("identify") != std::string::npos)) {
    emit_coap_ack_response(COAP_CODE_CHANGED, coap, mac, rx_key, nullptr, 0, outbound_frames);
    ESP_LOGI(TAG, "[%s] Responded to PUT /d/identify with 2.04 Changed", config_.serial_no.c_str());
    return;
  }

  // Case 6b: Inbound GET /d/config or /d/{serial}/config (Device Configuration Query)
  if (coap.code == COAP_CODE_GET && (coap.uri_path == "d/config" || coap.uri_path.find("/config") != std::string::npos)) {
    std::vector<uint8_t> cfg_tlv = protocol::build_d_config_tlv(config_.home_id, config_.zone_id, config_.zone_role);
    emit_coap_ack_response(COAP_CODE_CONTENT, coap, mac, rx_key, cfg_tlv.data(), cfg_tlv.size(), outbound_frames);
    ESP_LOGI(TAG, "[%s] Responded to GET /d/config with 2.05 Content (home_id=%lu, zone_id=%lu)",
             config_.serial_no.c_str(), (unsigned long)config_.home_id, (unsigned long)config_.zone_id);
    return;
  }

  // Case 6c: Inbound PUT /d/config or /d/{serial}/config (Device Configuration Push)
  if (coap.code == COAP_CODE_PUT && (coap.uri_path == "d/config" || coap.uri_path.find("/config") != std::string::npos)) {
    auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
    for (const auto &t : tlvs) {
      if (t.tag == TLV_ZONE_BINDING_015E && t.value.size() >= 2) {
        config_.zone_role = t.value[0];
        config_.zone_id = t.value[1];
        config_.is_measuring_leader = (config_.zone_id != 0 && ((config_.zone_role & 0x08) != 0));
      } else if (t.tag == TLV_HOME_ID_015C && t.value.size() >= 4) {
        config_.home_id = ((uint32_t)t.value[0] << 24) | ((uint32_t)t.value[1] << 16) |
                          ((uint32_t)t.value[2] << 8) | (uint32_t)t.value[3];
      } else if (t.tag == TLV_TEMPERATURE_OFFSET_0140 && t.value.size() >= 2) {
        config_.temp_offset_raw = (int16_t)((t.value[0] << 8) | t.value[1]);
      }
    }
    emit_coap_ack_response(COAP_CODE_CHANGED, coap, mac, rx_key, nullptr, 0, outbound_frames);
    if (is_con_dup) {
      ESP_LOGD(TAG, "[%s] Replayed 2.04 Changed ACK for duplicate PUT /d/config MID=0x%04X",
               config_.serial_no.c_str(), coap.mid);
      return;
    }
    ESP_LOGI(TAG, "[%s] Updated from PUT /d/config: zone_id=%lu, role=0x%02X, home_id=%lu, replied 2.04 Changed",
             config_.serial_no.c_str(), (unsigned long)config_.zone_id, config_.zone_role, (unsigned long)config_.home_id);

    if (config_.home_id > 0 && config_.zone_id > 0) {
      config_.zone_config_block = 0;
      std::string z_cfg_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/config";
      ESP_LOGI(TAG, "[%s] Triggering GET %s (block 0)", config_.serial_no.c_str(), z_cfg_path.c_str());
      OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET,
                                                      z_cfg_path,
                                                      nullptr, 0, config_.ib_mac,
                                                      0, 3);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));
    }
    return;
  }

  // Case 7: Inbound GET /z/extui (Zone Binding Query)
  if (coap.code == COAP_CODE_GET && (coap.uri_path == "z/extui" || coap.uri_path.rfind("z/extui", 0) == 0)) {
    std::vector<uint8_t> extui_tlv = protocol::build_z_extui_tlv(config_.target_url_s, config_.target_url_p);
    emit_coap_ack_response(COAP_CODE_CONTENT, coap, mac, rx_key, extui_tlv.data(), extui_tlv.size(), outbound_frames);
    ESP_LOGI(TAG, "[%s] Responded to GET /z/extui with target URLs", config_.serial_no.c_str());
    return;
  }

  // Case 8: Inbound PUT /z/extui (Zone Binding Update)
  if (coap.code == COAP_CODE_PUT && (coap.uri_path == "z/extui" || coap.uri_path.rfind("z/extui", 0) == 0)) {
    auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
    for (const auto &t : tlvs) {
      if (t.tag == TLV_EXTUI_TARGET_URL_S) {
        config_.target_url_s.assign((const char *)t.value.data(), t.value.size());
      } else if (t.tag == TLV_EXTUI_TARGET_URL_P) {
        config_.target_url_p.assign((const char *)t.value.data(), t.value.size());
        if (protocol::parse_mac_from_coap_url(config_.target_url_p, config_.peer_va_mac)) {
          config_.peer_va_known = true;
        }
      }
    }
    emit_coap_ack_response(COAP_CODE_CREATED, coap, mac, rx_key, nullptr, 0, outbound_frames);
    ESP_LOGI(TAG, "[%s] Stored binding URLs from PUT /z/extui (leader=%d): url_s='%s' url_p='%s' -> replied 2.01 Created",
             config_.serial_no.c_str(), config_.is_measuring_leader,
             config_.target_url_s.c_str(), config_.target_url_p.c_str());
    return;
  }

  // Case 9: Inbound GET or PUT /z/p (Zone Telemetry Query or Update)
  if (coap.uri_path == "z/p" || coap.uri_path.rfind("z/p", 0) == 0) {
    if (coap.code == COAP_CODE_GET) {
      std::vector<uint8_t> zp_tlv = protocol::build_z_p_tlv(config_.target_temp_celsius, config_.target_humidity_pct, config_.current_demand_percent);
      emit_coap_ack_response(COAP_CODE_CONTENT, coap, mac, rx_key, zp_tlv.data(), zp_tlv.size(), outbound_frames);
      ESP_LOGI(TAG, "[%s] Responded to GET /z/p with temp=%.2f hum=%.1f",
               config_.serial_no.c_str(), config_.target_temp_celsius, config_.target_humidity_pct);
      return;
    } else if (coap.code == COAP_CODE_PUT) {
      auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
      for (const auto &t : tlvs) {
        if (t.tag == TLV_ZONE_TEMP_4060 && t.value.size() >= 2) {
          int16_t raw_temp = (int16_t)((t.value[0] << 8) | t.value[1]);
          config_.target_temp_celsius = raw_temp / 100.0f;
        } else if (t.tag == TLV_HUMIDITY_PERCENT && t.value.size() >= 2) {
          uint16_t raw_hum = (t.value[0] << 8) | t.value[1];
          config_.target_humidity_pct = raw_hum / 10.0f;
        }
      }
      emit_coap_ack_response(COAP_CODE_CHANGED, coap, mac, rx_key, nullptr, 0, outbound_frames);
      ESP_LOGI(TAG, "[%s] Processed PUT /z/p: temp=%.2fC hum=%.1f%% -> replied 2.04 Changed",
               config_.serial_no.c_str(), config_.target_temp_celsius, config_.target_humidity_pct);
      return;
    }
  }

  // Case 10: Inbound GET /z/s (Zone State Query)
  if (coap.code == COAP_CODE_GET && (coap.uri_path == "z/s" || coap.uri_path.rfind("z/s", 0) == 0)) {
    std::vector<uint8_t> zs_tlv = protocol::build_z_s_tlv(config_.zone_mode, config_.zone_id, config_.setpoint_temp_celsius);
    emit_coap_ack_response(COAP_CODE_CONTENT, coap, mac, rx_key, zs_tlv.data(), zs_tlv.size(), outbound_frames);
    if (is_con_dup) {
      ESP_LOGD(TAG, "[%s] Responded to duplicate GET /z/s MID=0x%04X with setpoint=%.2fC",
               config_.serial_no.c_str(), coap.mid, config_.setpoint_temp_celsius);
    } else {
      ESP_LOGI(TAG, "[%s] Responded to GET /z/s with setpoint=%.2fC", config_.serial_no.c_str(), config_.setpoint_temp_celsius);
    }
    return;
  }

  // Case 11: Inbound PUT /z/s (Zone Setpoint Update)
  if (coap.code == COAP_CODE_PUT && (coap.uri_path == "z/s" || coap.uri_path.rfind("z/s", 0) == 0)) {
    float prev_sp = config_.setpoint_temp_celsius;
    uint8_t prev_mode = config_.zone_mode;
    uint8_t prev_demand = config_.current_demand_percent;

    auto tlvs = protocol::parse_tlvs(coap.payload.data(), coap.payload.size());
    for (const auto &t : tlvs) {
      if ((t.tag == TLV_ZONE_TARGET_TEMP_6200 || t.tag == TLV_ZONE_OVERLAY_TEMP_6280) && t.value.size() >= 2) {
        int16_t raw_sp = (int16_t)((t.value[0] << 8) | t.value[1]);
        config_.setpoint_temp_celsius = raw_sp / 100.0f;
      } else if (t.tag == TLV_ZONE_OVERLAY_MODE_6240 && t.value.size() >= 1) {
        config_.zone_mode = t.value[0];
      }
    }

    emit_coap_ack_response(COAP_CODE_CHANGED, coap, mac, rx_key, nullptr, 0, outbound_frames);

    if (is_con_dup) {
      ESP_LOGD(TAG, "[%s] Replayed 2.04 Changed ACK for duplicate PUT /z/s MID=0x%04X (setpoint=%.2fC)",
               config_.serial_no.c_str(), coap.mid, config_.setpoint_temp_celsius);
      return;
    }

    ESP_LOGI(TAG, "[%s] Processed PUT /z/s: mode=%d setpoint=%.2fC -> replied 2.04 Changed",
             config_.serial_no.c_str(), config_.zone_mode, config_.setpoint_temp_celsius);

    // Calculate immediate closed-loop PID demand
    uint8_t demand = calculate_immediate_pid();

    bool sp_changed = (std::abs(config_.setpoint_temp_celsius - prev_sp) > 0.05f) || (config_.zone_mode != prev_mode);
    bool demand_changed = (demand != prev_demand);

    // Only trigger immediate updates if setpoint or demand actually changed
    if (sp_changed || demand_changed) {
      if (config_.home_id > 0 && config_.zone_id > 0) {
        std::string act_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/act";
        std::vector<uint8_t> act_tlv = protocol::build_z_act_tlv(demand);
        OutboundFrame act_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, act_path,
                                                            act_tlv.data(), act_tlv.size(), config_.ib_mac);
        if (!act_frame.empty()) outbound_frames.push_back(std::move(act_frame));
      }

      if (config_.is_measuring_leader) {
        std::vector<uint8_t> zp_tlv = protocol::build_z_p_tlv(config_.target_temp_celsius, config_.target_humidity_pct, config_.current_demand_percent);
        std::string zp_query = (config_.zone_id > 0) ? ("lid=" + std::to_string(config_.zone_id)) : "";
        OutboundFrame zp_frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, "z/p",
                                                            zp_tlv.data(), zp_tlv.size(), config_.ib_mac,
                                                            -1, 4, 0, 1800, zp_query);
        if (!zp_frame.empty()) outbound_frames.push_back(std::move(zp_frame));
      }
    }
    return;
  }

  // Case 12: Standard CON request fallback requiring empty 2.04 Changed ACK
  if (coap.type == COAP_TYPE_CON) {
    emit_coap_ack_response(COAP_CODE_CHANGED, coap, mac, rx_key, nullptr, 0, outbound_frames);
    ESP_LOGI(TAG, "[%s] Emitted default 2.04 Changed ACK for mid=0x%04X", config_.serial_no.c_str(), coap.mid);
  }
}

void RUStateMachine::track_outbound_coap(uint16_t mid, const std::string &path, uint8_t type, uint8_t code) {
  OutboundCoAPTracker tr;
  tr.mid = mid;
  tr.path = path;
  tr.type = type;
  tr.code = code;
  tr.timestamp_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
  outbound_coap_history_.push_back(std::move(tr));
  if (outbound_coap_history_.size() > 32) {
    outbound_coap_history_.erase(outbound_coap_history_.begin());
  }
}

std::string RUStateMachine::lookup_outbound_path(uint16_t mid) {
  for (auto it = outbound_coap_history_.rbegin(); it != outbound_coap_history_.rend(); ++it) {
    if (it->mid == mid) {
      return it->path;
    }
  }
  for (const auto &p : config_.pending_cons) {
    if (p.mid == mid && !p.path.empty()) {
      return p.path;
    }
  }
  return "";
}

OutboundFrame RUStateMachine::build_encrypted_coap_frame(uint8_t type, uint8_t code, const std::string &path,
                                                         const uint8_t *payload, size_t payload_len,
                                                         const uint8_t *dest_mac,
                                                         int32_t block2_num, uint8_t block2_szx,
                                                         uint16_t dst_port_override,
                                                         uint32_t max_age,
                                                         const std::string &uri_query) {
  uint16_t mid = config_.coap_mid++;

  bool has_valid_token = false;
  if (config_.has_session_token) {
    for (size_t i = 0; i < 8; i++) {
      if (config_.session_token[i] != 0) {
        has_valid_token = true;
        break;
      }
    }
  }

  const uint8_t *tok_ptr = (path != "auth/token" && has_valid_token) ? config_.session_token : nullptr;

  std::vector<uint8_t> coap = protocol::serialize_coap(type, code, mid, nullptr, 0, path,
                                                      payload, payload_len, tok_ptr,
                                                      block2_num, block2_szx,
                                                      max_age, uri_query);

  const uint8_t *dst = dest_mac ? dest_mac : (config_.ib_mac_known ? config_.ib_mac : nullptr);
  uint8_t dispatch_mode = 0x7E;
  uint32_t fc = config_.frame_counter++;

  uint16_t dst_port = dst_port_override;
  if (dst_port == 0) {
    if ((path == "z/p" || path == "z/extui" || path == "z/s") && has_valid_token) {
      dst_port = 5683;
    } else if (path == "d/info") {
      dst_port = 5683;
    } else {
      dst_port = 4005;
    }
  }

  bool is_op = (config_.has_op_key && (config_.state >= STATE_ONBOARD_FW_STATE));
  bool is_routed = (dest_mac != nullptr && config_.ib_mac_known && std::memcmp(dest_mac, config_.ib_mac, 8) != 0);
  std::vector<uint8_t> pt = protocol::encapsulate_6lowpan_udp(coap.data(), coap.size(),
                                                             config_.mac_addr, dst,
                                                             5683, dst_port, dispatch_mode,
                                                             fc, is_op, is_routed);

  uint8_t seq = config_.seq_num++;
  const uint8_t *mac_dst = is_routed ? config_.ib_mac : dst;
  std::vector<uint8_t> hdr = protocol::build_mac_header(seq, config_.mac_addr, mac_dst, (type == COAP_TYPE_CON));

  const uint8_t *key = config_.has_op_key ? config_.op_key : PAIRING_KEY;
  std::vector<uint8_t> frame = protocol::encrypt_ccm(hdr.data(), pt.data(), pt.size(), key);

  track_outbound_coap(mid, path, type, code);

  // Track CON frames for retransmission
  if (type == COAP_TYPE_CON && !frame.empty()) {
    uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000ULL);
    PendingCON pending;
    pending.mid = mid;
    pending.seq = seq;
    pending.fc = fc;
    pending.mac_confirmed = false;
    pending.frame = frame;
    pending.timeout_ms = 2000;
    pending.next_tx_ms = now_ms + pending.timeout_ms; // First retry after ACK_TIMEOUT
    pending.retries = 0;
    pending.path = path;
    config_.pending_cons.push_back(pending);
  }

  ESP_LOGI(TAG, "[%s] TX CoAP seq=%u fc=%lu type=%u code=%u.%02u mid=0x%04X path='%s' (payload=%zuB)",
           config_.serial_no.c_str(), seq, (unsigned long)fc, type, code >> 5, code & 0x1F,
           mid, path.c_str(), payload_len);

  return OutboundFrame(std::move(frame), fc, seq);
}

OutboundFrame RUStateMachine::build_encrypted_icmp_frame(const std::vector<uint8_t> &pt_icmp,
                                                         const uint8_t *dest_mac,
                                                         const uint8_t *key_override) {
  const uint8_t *dst = dest_mac ? dest_mac : (config_.ib_mac_known ? config_.ib_mac : nullptr);
  bool is_unicast = (dst != nullptr && !(dst[0] == 0xFF && dst[7] == 0xFF));
  uint8_t seq = config_.seq_num++;
  // Unicast frames to IB request hardware MAC ACK (0x69EC), broadcast frames do not (0x49E8)
  std::vector<uint8_t> hdr = protocol::build_mac_header(seq, config_.mac_addr, dst, is_unicast);

  uint32_t fc = 0;
  if (pt_icmp.size() >= 8 && pt_icmp[3] == 0x04) {
    fc = pt_icmp[4] | ((uint32_t)pt_icmp[5] << 8) | ((uint32_t)pt_icmp[6] << 16) | ((uint32_t)pt_icmp[7] << 24);
  }

  const uint8_t *key = key_override ? key_override : ((config_.state >= STATE_ONBOARD_FW_STATE && config_.has_op_key) ? config_.op_key : PAIRING_KEY);
  std::vector<uint8_t> frame = protocol::encrypt_ccm(hdr.data(), pt_icmp.data(), pt_icmp.size(), key);
  return OutboundFrame(std::move(frame), fc, seq);
}

void RUStateMachine::emit_coap_ack_response(uint8_t coap_code, const ParsedCoAP &coap, const ParsedMac &mac,
                                            const uint8_t *rx_key, const uint8_t *payload, size_t payload_len,
                                            std::vector<OutboundFrame> &outbound_frames) {
  std::vector<uint8_t> ack_coap;
  if (payload != nullptr && payload_len > 0) {
    ack_coap = protocol::serialize_coap(COAP_TYPE_ACK, coap_code, coap.mid,
                                        coap.token.data(), coap.token.size(), "",
                                        payload, payload_len);
  } else {
    ack_coap = protocol::build_coap_ack(coap.mid, coap_code,
                                        coap.token.data(), coap.token.size());
  }
  bool is_op = (config_.has_op_key && (config_.state >= STATE_ONBOARD_FW_STATE));
  const uint8_t *peer_dst = coap.is_mesh_routed ? coap.mesh_peer_mac : mac.src_mac;

  std::vector<uint8_t> pt = protocol::encapsulate_6lowpan_udp(ack_coap.data(), ack_coap.size(),
                                                             config_.mac_addr, peer_dst,
                                                             coap.dst_port, coap.src_port,
                                                             coap.is_mesh_routed ? 0x7C : 0x7E,
                                                             config_.frame_counter++,
                                                             is_op, coap.is_mesh_routed);
  OutboundFrame frame = build_encrypted_icmp_frame(pt, mac.src_mac, rx_key);
  if (!frame.empty()) {
    track_outbound_response(frame.seq, coap.mid);
    outbound_frames.push_back(std::move(frame));
  }
}

void RUStateMachine::begin_onboarding(std::vector<OutboundFrame> &outbound_frames) {
  config_.state = STATE_ONBOARD_FW_STATE;
  config_.last_telemetry_ts = (uint32_t)(esp_timer_get_time() / 1000000ULL);
  config_.pending_cons.clear();

  ESP_LOGI(TAG, "[%s] Starting onboarding sequence (fw/state -> config -> act -> err -> sen)",
           config_.serial_no.c_str());

  // Stage 1: PUT /d/{serial}/fw/state (CON)
  std::vector<uint8_t> fw_tlv = protocol::build_d_fw_state_tlv(13762, 13059, "c54baf8");
  std::string fw_path = "d/" + config_.serial_no + "/fw/state";
  OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT, fw_path,
                                                  fw_tlv.data(), fw_tlv.size(), config_.ib_mac);
  if (!frame.empty()) outbound_frames.push_back(std::move(frame));
}

void RUStateMachine::advance_onboarding(std::vector<OutboundFrame> &outbound_frames) {
  std::string base_path = "d/" + config_.serial_no;

  switch (config_.state) {
    case STATE_ONBOARD_FW_STATE: {
      // fw/state ACK received → GET /d/{serial}/config
      config_.state = STATE_ONBOARD_CONFIG;
      ESP_LOGI(TAG, "[%s] Onboard: fw/state ACKed → GET config", config_.serial_no.c_str());
      OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET,
                                                      base_path + "/config",
                                                      nullptr, 0, config_.ib_mac);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));
      break;
    }
    case STATE_ONBOARD_CONFIG: {
      // config response received: if zone_id and home_id known, fetch zone config!
      if (config_.home_id > 0 && config_.zone_id > 0) {
        config_.state = STATE_ONBOARD_ZONE_CONFIG;
        config_.zone_config_block = 0;
        std::string z_cfg_path = "h/" + std::to_string(config_.home_id) + "/z/" + std::to_string(config_.zone_id) + "/config";
        ESP_LOGI(TAG, "[%s] Onboard: config received -> GET %s (block 0)", config_.serial_no.c_str(), z_cfg_path.c_str());
        OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_GET,
                                                        z_cfg_path,
                                                        nullptr, 0, config_.ib_mac,
                                                        0, 3);
        if (!frame.empty()) outbound_frames.push_back(std::move(frame));
        break;
      }
      config_.state = STATE_ONBOARD_ACT;
      ESP_LOGI(TAG, "[%s] Onboard: config received -> PUT act", config_.serial_no.c_str());
      std::vector<uint8_t> act_tlv;
      protocol::append_tlv_u8(act_tlv, TLV_ACTUATOR_ACTIVE, 0);
      OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT,
                                                      base_path + "/act",
                                                      act_tlv.data(), act_tlv.size(), config_.ib_mac);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));
      break;
    }
    case STATE_ONBOARD_ZONE_CONFIG: {
      // Zone config finished -> advance to act
      config_.state = STATE_ONBOARD_ACT;
      ESP_LOGI(TAG, "[%s] Onboard: zone config complete -> PUT act", config_.serial_no.c_str());
      std::vector<uint8_t> act_tlv;
      protocol::append_tlv_u8(act_tlv, TLV_ACTUATOR_ACTIVE, 0);
      OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT,
                                                      base_path + "/act",
                                                      act_tlv.data(), act_tlv.size(), config_.ib_mac);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));
      break;
    }
    case STATE_ONBOARD_ACT: {
      // act ACK received → PUT /d/{serial}/err
      config_.state = STATE_ONBOARD_ERR;
      ESP_LOGI(TAG, "[%s] Onboard: act ACKed → PUT err", config_.serial_no.c_str());
      std::vector<uint8_t> err_tlv;
      protocol::append_tlv_u32(err_tlv, 0x01a3, 0); // Error flags = 0 (no errors)
      OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT,
                                                      base_path + "/err",
                                                      err_tlv.data(), err_tlv.size(), config_.ib_mac);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));
      break;
    }
    case STATE_ONBOARD_ERR: {
      // err ACK received → PUT /d/{serial}/sen (initial telemetry)
      config_.state = STATE_ONBOARD_SEN;
      ESP_LOGI(TAG, "[%s] Onboard: err ACKed → PUT sen (initial telemetry)", config_.serial_no.c_str());
      std::vector<uint8_t> sen_tlv = protocol::build_d_sen_tlv(
          config_.target_temp_celsius, config_.target_humidity_pct,
          config_.target_battery_mv, config_.target_ambient_light, 0, 0);
      OutboundFrame frame = build_encrypted_coap_frame(COAP_TYPE_CON, COAP_CODE_PUT,
                                                      base_path + "/sen",
                                                      sen_tlv.data(), sen_tlv.size(), config_.ib_mac);
      if (!frame.empty()) outbound_frames.push_back(std::move(frame));
      break;
    }
    case STATE_ONBOARD_SEN: {
      // sen ACK received → OPERATIONAL
      config_.state = STATE_OPERATIONAL;
      config_.last_telemetry_ts = (uint32_t)(esp_timer_get_time() / 1000000ULL);
      config_.last_link_probe_ts = config_.last_telemetry_ts;
      config_.pending_cons.clear();
      ESP_LOGI(TAG, "[%s] Onboarding complete. STATE_OPERATIONAL", config_.serial_no.c_str());
      break;
    }
    default:
      break;
  }
}

} // namespace tado_emulator
} // namespace esphome
