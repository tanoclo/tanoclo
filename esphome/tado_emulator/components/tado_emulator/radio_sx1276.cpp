/**
 * @file radio_sx1276.cpp
 * @brief Implementation of SX1276 sub-GHz transceiver HAL.
 */

#include "radio_sx1276.h"
#include <esphome/core/log.h>
#include <algorithm>
#include <cstring>

namespace esphome {
namespace tado_emulator {

static const char *const TAG = "tado_radio";

SX1276Radio::SX1276Radio(TadoSPIDevice *spi) : spi_(spi) {
  spi_mutex_ = xSemaphoreCreateMutex();
}

uint8_t SX1276Radio::read_reg(uint8_t reg) {
  if (!spi_) return 0;
  spi_->enable();
  spi_->transfer_byte(reg & 0x7F);
  uint8_t val = spi_->transfer_byte(0x00);
  spi_->disable();
  return val;
}

void SX1276Radio::write_reg(uint8_t reg, uint8_t val) {
  if (!spi_) return;
  spi_->enable();
  spi_->transfer_byte(reg | 0x80);
  spi_->transfer_byte(val);
  spi_->disable();
}

void SX1276Radio::read_buf(uint8_t reg, uint8_t *buf, size_t len) {
  if (!spi_ || !buf || len == 0) return;
  spi_->enable();
  spi_->transfer_byte(reg & 0x7F);
  for (size_t i = 0; i < len; i++) {
    buf[i] = spi_->transfer_byte(0x00);
  }
  spi_->disable();
}

void SX1276Radio::write_buf(uint8_t reg, const uint8_t *buf, size_t len) {
  if (!spi_ || !buf || len == 0) return;
  spi_->enable();
  spi_->transfer_byte(reg | 0x80);
  for (size_t i = 0; i < len; i++) {
    spi_->transfer_byte(buf[i]);
  }
  spi_->disable();
}

void SX1276Radio::reset_hardware() {
  if (rst_pin_ != nullptr) {
    rst_pin_->setup();
    rst_pin_->digital_write(false);
    delay(10);
    rst_pin_->digital_write(true);
    delay(20);
  }
}

void SX1276Radio::flush_fifo() {
  int flush_count = 0;
  while (!(read_reg(REG_IRQ_FLAGS_2) & 0x40) && flush_count < 64) {
    read_reg(REG_FIFO);
    flush_count++;
  }
  write_reg(REG_IRQ_FLAGS_2, 0x10);  // Clear FifoOverrun
}

void SX1276Radio::restart_rx() {
  // RestartRxWithoutPllLock (bit6) | AfcAutoOn | AgcAutoOn | RxTrigger — same as sniffer/pairing.
  write_reg(REG_RX_CONFIG, RX_CONFIG_RESTART);
}

bool SX1276Radio::init_radio() {
  if (xSemaphoreTake(spi_mutex_, pdMS_TO_TICKS(500)) != pdTRUE) {
    ESP_LOGE(TAG, "Failed to take SPI mutex during radio init");
    return false;
  }

  reset_hardware();

  uint8_t version = read_reg(REG_VERSION);
  ESP_LOGI(TAG, "SX1276 Silicon Version: 0x%02X", version);
  if (version != 0x12 && version != 0x22) {
    ESP_LOGW(TAG, "Unexpected SX1276 version 0x%02X (expected 0x12)", version);
  }

  // Put in Sleep mode, then FSK mode
  write_reg(REG_OP_MODE, 0x00); // Sleep, FSK
  delay(10);
  write_reg(REG_OP_MODE, 0x01); // STDBY, FSK
  delay(10);

  // Bitrate: 50 kbps
  write_reg(REG_BITRATE_MSB, 0x02);
  write_reg(REG_BITRATE_LSB, 0x80);

  // Frequency Deviation: 25.39 kHz (0x01A0) — matches CC110L / tado_sniffer / rf_protocol.md
  write_reg(REG_FDEV_MSB, 0x01);
  write_reg(REG_FDEV_LSB, 0xA0);

  // Carrier Frequency: Channel 26 = 868.323 MHz
  uint32_t f_hz = 863125000UL + ((uint32_t)channel_ * 199951UL);
  uint32_t frf = (uint32_t)((double)f_hz / 61.03515625 + 0.5);
  write_reg(REG_FRF_MSB, (frf >> 16) & 0xFF);
  write_reg(REG_FRF_MID, (frf >> 8) & 0xFF);
  write_reg(REG_FRF_LSB, frf & 0xFF);

  // LNA: Maximum gain + LNA Boost
  write_reg(REG_LNA, 0x23);

  // RX Config: AfcAutoOn, AgcAutoOn, RxTrigger=PreambleDetect+RSSI
  write_reg(REG_RX_CONFIG, RX_CONFIG_BASE);

  // Receiver Bandwidth: 100 kHz
  write_reg(REG_RX_BW, 0x0A);
  // AFC Bandwidth: 166.67 kHz
  write_reg(REG_AFC_BW, 0x01);

  // AFC auto-clear on RX start
  write_reg(REG_AFC_FEI, 0x20);
  // RSSI Threshold: -105 dBm
  write_reg(REG_RSSITHRESH, 0xD2);

  // TX Preamble: 4 bytes
  write_reg(REG_PREAMBLE_MSB, 0x00);
  write_reg(REG_PREAMBLE_LSB, 0x04);

  // 3-byte preamble detection, tolerance=10
  write_reg(REG_PREAMBLE_DETECT, 0xCA);

  // Sync Word: D3 91 D3 91 (4-byte matches CC110L)
  write_reg(REG_SYNC_CONFIG, 0x73);
  write_reg(REG_SYNC_VALUE_1, 0xD3);
  write_reg(REG_SYNC_VALUE_2, 0x91);
  write_reg(REG_SYNC_VALUE_3, 0xD3);
  write_reg(REG_SYNC_VALUE_4, 0x91);

  // Packet Config: Variable length, CRC ON, CCITT CRC
  write_reg(REG_PACKET_CONFIG_1, 0x99);
  write_reg(REG_PACKET_CONFIG_2, 0x40);
  write_reg(REG_PAYLOAD_LENGTH, 0x7F); // Max 127 bytes

  // PA_BOOST at maximum output power
  write_reg(REG_PA_CONFIG, 0x8F);
  // GFSK shaping BT=1.0
  write_reg(REG_PARAMP, 0x29);
  // Map DIO0=PayloadReady/PacketSent, DIO2=SyncAddress (0x0C) — same as sniffer
  write_reg(REG_DIO_MAPPING_1, 0x0C);
  // FIFO Threshold = 14, TxStartCondition = FIFO Not Empty
  write_reg(REG_FIFO_THRESH, 0x8E);

  // Continuous Receive Mode. Entering RX is not enough: the packet engine
  // stays idle until RestartRx. A transmit used to do that on the way back
  // to receive, so a listen-only boot heard nothing.
  write_reg(REG_OP_MODE, 0x05);
  restart_rx();

  xSemaphoreGive(spi_mutex_);
  ESP_LOGI(TAG, "SX1276 Transceiver configured on Channel %d (%.3f MHz)", channel_, f_hz / 1e6);
  return true;
}

bool SX1276Radio::send_frame(const uint8_t *frame, size_t len) {
  if (!frame || len == 0 || len > 255) return false;

  if (xSemaphoreTake(spi_mutex_, pdMS_TO_TICKS(100)) != pdTRUE) return false;

  // Defer if actively receiving a frame
  uint32_t defer_start = millis();
  while ((read_reg(REG_IRQ_FLAGS_1) & 0x1A) && (millis() - defer_start < 5)) {
    delayMicroseconds(100);
  }

  // Switch to STDBY
  write_reg(REG_OP_MODE, 0x01);
  delayMicroseconds(150);

  // Flush leftover FIFO bytes
  flush_fifo();

  // Pre-load FIFO with length byte + up to 63 bytes
  if (!spi_) { xSemaphoreGive(spi_mutex_); return false; }
  spi_->enable();
  spi_->transfer_byte(REG_FIFO | 0x80);
  spi_->transfer_byte((uint8_t)len);
  size_t initial_chunk = std::min(len, (size_t)63);
  for (size_t i = 0; i < initial_chunk; i++) {
    spi_->transfer_byte(frame[i]);
  }
  size_t written = initial_chunk;
  spi_->disable();

  // TX mode
  write_reg(REG_OP_MODE, 0x03);

  // Stream remaining bytes into FIFO as space opens.
  // RegIrqFlags2 (0x3F):
  // Bit 5 (0x20) = FifoLevel (1 when > FifoThreshold bytes in FIFO)
  // When FifoLevel is 0, FIFO has at most FifoThreshold (14) bytes.
  // Exactly 64 - 14 = 50 bytes are guaranteed free in the FIFO!
  // Burst-write next chunk (up to 32 bytes) strictly when FifoLevel is 0.
  while (written < len) {
    uint8_t irq2 = read_reg(REG_IRQ_FLAGS_2);

    if (!(irq2 & 0x20)) { // FifoLevel == 0 (<= 14 bytes remaining in FIFO)
      size_t batch = std::min(len - written, (size_t)32);
      spi_->enable();
      spi_->transfer_byte(REG_FIFO | 0x80);
      for (size_t b = 0; b < batch; b++) {
        spi_->transfer_byte(frame[written++]);
      }
      spi_->disable();
    } else {
      // FIFO still has > 14 bytes; wait for transmitter to drain
      delayMicroseconds(20);
    }
  }

  // Wait for PacketSent (irq2 & 0x08)
  uint32_t start_tx = millis();
  while (!(read_reg(REG_IRQ_FLAGS_2) & 0x08)) {
    if (millis() - start_tx > 50) {
      ESP_LOGW(TAG, "SX1276 TX timeout");
      break;
    }
    delayMicroseconds(50);
  }

  // Clear PacketSent, return to Continuous RX, then RestartRx so the packet
  // engine is not left wedged after TX (sniffer never TXes; this path matters).
  write_reg(REG_IRQ_FLAGS_2, 0x08);
  flush_fifo();
  write_reg(REG_OP_MODE, 0x05);
  restart_rx();
  // The FIFO was flushed and RX restarted, so a frame identical to the last
  // delivery is now a real retry (e.g. our ACK was lost), not a stale copy.
  delivered_len_ = 0;

  xSemaphoreGive(spi_mutex_);
  return true;
}

// A PayloadReady still asserted this long after a delivery is the same frame
// left in the FIFO, not a new one: flush and RestartRx. An identical frame
// seen again within this window of its delivery is that stale copy. A real
// retransmission needs a fresh preamble and the whole frame on air again, and
// the bridge first waits out its ACK timeout, so a MAC retry the window drops
// is followed by the bridge's next retry or its CoAP retransmission.
static constexpr uint32_t STALE_FIFO_MS = 30;

bool SX1276Radio::read_rx_packet(RxPacket &pkt) {
  if (xSemaphoreTake(spi_mutex_, pdMS_TO_TICKS(5)) != pdTRUE) return false;

  uint8_t irq2 = read_reg(REG_IRQ_FLAGS_2);
  bool payload_ready = (irq2 & 0x04) != 0;
  bool fifo_empty = (irq2 & 0x40) != 0;

  // IrqFlags1 bits (SX1276): bit0 sync, bit1 preamble, bit3 RSSI. PreambleDetect
  // stays set until the packet ends or RX restarts. A transmit used to provide
  // that restart; with transmit suppressed the engine wedges on the first
  // preamble and later frames never reach the FIFO.
  static uint32_t s_preamble_ms = 0;
  uint8_t irq1 = read_reg(REG_IRQ_FLAGS_1);
  if ((irq1 & 0x02) != 0 && s_preamble_ms == 0) {
    s_preamble_ms = millis();
  }

  // One delivery per PayloadReady assertion. The poll loop used to re-read the
  // same beacon until the next real frame replaced it.
  if (packet_latched_) {
    if (!payload_ready || fifo_empty) {
      packet_latched_ = false;
    } else if (millis() - packet_latched_ms_ > STALE_FIFO_MS) {
      flush_fifo();
      write_reg(REG_IRQ_FLAGS_2, 0xFF);
      restart_rx();
      packet_latched_ = false;
    }
    xSemaphoreGive(spi_mutex_);
    return false;
  }

  if (irq2 & 0x10) { // FifoOverrun
    ESP_LOGW(TAG, "FIFO Overrun — flushing and RestartRx");
    flush_fifo();
    restart_rx();
    packet_latched_ = false;
    xSemaphoreGive(spi_mutex_);
    return false;
  }

  // DIO2 (SyncAddress) wakes this task as a frame starts, before the length
  // byte is in the FIFO. The length byte follows the sync word within
  // ~160 us at 50 kbps, so wait up to 1 ms for it rather than the next poll.
  if (fifo_empty && (irq1 & 0x01) != 0) {
    uint32_t sync_wait = micros();
    while (micros() - sync_wait < 1000) {
      irq2 = read_reg(REG_IRQ_FLAGS_2);
      if ((irq2 & 0x40) == 0) break;
      delayMicroseconds(20);
    }
    fifo_empty = (irq2 & 0x40) != 0;
  }

  if (fifo_empty) {
    uint32_t now = millis();
    if (s_preamble_ms != 0 && now - s_preamble_ms > 40) {
      restart_rx();
      s_preamble_ms = 0;
      static uint32_t s_restart_log_ms = 0;
      if (now - s_restart_log_ms > 2000) {
        s_restart_log_ms = now;
        ESP_LOGD(TAG, "RX restart: preamble without a packet");
      }
    }
    xSemaphoreGive(spi_mutex_);
    return false;
  }

  s_preamble_ms = 0;

  // Length byte first (variable-length packet mode)
  uint8_t len = read_reg(REG_FIFO);
  if (len == 0 || len > 127) {
    ESP_LOGW(TAG, "Invalid RX length byte %u — flushing and RestartRx", len);
    flush_fifo();
    restart_rx();
    xSemaphoreGive(spi_mutex_);
    return false;
  }

  pkt.length = len;
  pkt.timestamp_ms = millis();
  pkt.rssi = -(int16_t)(read_reg(REG_RSSIVALUE) / 2);
  pkt.crc_ok = false;

  // Leave the last payload byte in the FIFO until PayloadReady (IRQ2 bit 2).
  // Reading it early desynchronizes the SX1276 length pointer (see tado_sniffer /
  // tado_pairing read_packet_on_the_fly). Frames >64 B only survive with this path.
  size_t bytes_read = 0;
  size_t target_read_len = (size_t)len - 1;
  uint32_t start_drain = millis();
  uint32_t max_drain_ms = 30;

  while (bytes_read < target_read_len) {
    if (millis() - start_drain > max_drain_ms) {
      ESP_LOGW(TAG, "RX drain timeout (%u/%u) — flushing and RestartRx",
               (unsigned)bytes_read, (unsigned)len);
      flush_fifo();
      restart_rx();
      xSemaphoreGive(spi_mutex_);
      return false;
    }

    irq2 = read_reg(REG_IRQ_FLAGS_2);
    if (irq2 & 0x10) {
      ESP_LOGW(TAG, "FIFO Overrun mid-drain (%u/%u) — RestartRx",
               (unsigned)bytes_read, (unsigned)len);
      flush_fifo();
      restart_rx();
      xSemaphoreGive(spi_mutex_);
      return false;
    }

    if (irq2 & 0x20) {  // FifoLevel — burst up to 15 bytes
      size_t burst_len = std::min((size_t)15, target_read_len - bytes_read);
      if (burst_len > 0) {
        read_buf(REG_FIFO, pkt.data + bytes_read, burst_len);
        bytes_read += burst_len;
      }
    } else if (!(irq2 & 0x40)) {  // Not empty — single byte
      pkt.data[bytes_read++] = read_reg(REG_FIFO);
    } else {
      delayMicroseconds(fast_fifo_drain_ ? 50 : 80);
    }
  }

  // Wait for PayloadReady before pulling the final byte
  if (!(read_reg(REG_IRQ_FLAGS_2) & 0x04)) {
    delayMicroseconds(200);
  }
  uint32_t wait_start = micros();
  while (!(read_reg(REG_IRQ_FLAGS_2) & 0x04)) {
    if (micros() - wait_start > 5000) {
      break;
    }
    delayMicroseconds(10);
  }

  irq2 = read_reg(REG_IRQ_FLAGS_2);
  pkt.crc_ok = (irq2 & 0x02) != 0;

  // Final payload byte
  if (!(irq2 & 0x40)) {
    pkt.data[bytes_read++] = read_reg(REG_FIFO);
  } else {
    ESP_LOGW(TAG, "Missing final RX byte after PayloadReady — RestartRx");
    flush_fifo();
    restart_rx();
    xSemaphoreGive(spi_mutex_);
    return false;
  }

  if (!pkt.crc_ok) {
    ESP_LOGD(TAG, "RX CRC fail len=%u RSSI=%ddBm — RestartRx", len, pkt.rssi);
    flush_fifo();
    restart_rx();
    packet_latched_ = true;
    packet_latched_ms_ = millis();
    xSemaphoreGive(spi_mutex_);
    return false;
  }

  // The same frame can come back on the next poll after PayloadReady drops
  // (observed ~140 identical copies/s). Drop a byte-identical copy within
  // STALE_FIFO_MS of its delivery. The window is anchored on the delivery and
  // the whole frame is compared, so a bridge MAC retry after that window (same
  // seq, same bytes) is delivered and ACKed again, and any other frame is
  // delivered at once. The FIFO is flushed here; RestartRx is left to the
  // latch above, which fires if PayloadReady stays set past STALE_FIFO_MS.
  uint32_t now_ms = millis();
  bool replay = delivered_len_ == len && (now_ms - delivered_ms_) < STALE_FIFO_MS &&
                std::memcmp(pkt.data, delivered_buf_, len) == 0;
  if (!replay) {
    std::memcpy(delivered_buf_, pkt.data, len);
    delivered_len_ = len;
    delivered_ms_ = now_ms;
  }
  write_reg(REG_IRQ_FLAGS_2, 0xFF);
  flush_fifo();
  packet_latched_ = true;
  packet_latched_ms_ = now_ms;
  if (replay) {
    xSemaphoreGive(spi_mutex_);
    return false;
  }
  xSemaphoreGive(spi_mutex_);
  return (bytes_read == len);
}

} // namespace tado_emulator
} // namespace esphome
