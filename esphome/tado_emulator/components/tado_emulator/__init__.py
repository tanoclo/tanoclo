import esphome.codegen as cg
import esphome.config_validation as cv
from esphome import pins
from esphome.components import esp32, spi
from esphome.const import CONF_ID
from esphome.components import web_server_base

DEPENDENCIES = ['spi', 'web_server_base']

tado_emulator_ns = cg.esphome_ns.namespace('tado_emulator')
TadoEmulatorComponent = tado_emulator_ns.class_('TadoEmulatorComponent', cg.Component, spi.SPIDevice)

CONF_DIO0_PIN = "dio0_pin"
CONF_DIO2_PIN = "dio2_pin"  # SyncAddress — start FIFO drain early (TTGO LoRa32 V1.6.1: GPIO 32)
CONF_RST_PIN = "rst_pin"
CONF_CHANNEL = "channel"
CONF_WEB_SERVER_BASE_ID = "web_server_base_id"

CONF_AUTO_MAC_ACK = "auto_mac_ack"
CONF_FAST_FIFO_DRAIN = "fast_fifo_drain"  # Poll interval 1ms vs 10ms; drain path always on-the-fly

CONFIG_SCHEMA = cv.Schema({
    cv.GenerateID(): cv.declare_id(TadoEmulatorComponent),
    cv.Required(CONF_DIO0_PIN): pins.internal_gpio_input_pin_schema,
    cv.Optional(CONF_DIO2_PIN): pins.internal_gpio_input_pin_schema,
    cv.Required(CONF_RST_PIN): pins.internal_gpio_output_pin_schema,
    cv.Optional(CONF_CHANNEL, default=26): cv.int_,
    cv.Optional(CONF_AUTO_MAC_ACK, default=False): cv.boolean,
    cv.Optional(CONF_FAST_FIFO_DRAIN, default=True): cv.boolean,
    cv.Optional('server_url', default=''): cv.string,
    cv.Optional('api_key', default=''): cv.string,
    cv.Optional('capture', default=False): cv.boolean,
    cv.GenerateID(CONF_WEB_SERVER_BASE_ID): cv.use_id(web_server_base.WebServerBase),
}).extend(cv.COMPONENT_SCHEMA).extend(spi.spi_device_schema(False))

async def to_code(config):
    var = cg.new_Pvariable(config[CONF_ID])
    await cg.register_component(var, config)
    # ESPHome 2026.10 leaves AES-CCM out of mbedTLS unless a component asks for it.
    if hasattr(esp32, "require_mbedtls_tls_extras"):
        esp32.require_mbedtls_tls_extras(("CONFIG_MBEDTLS_CCM_C",))
    await spi.register_spi_device(var, config)
    
    dio0_pin = await cg.gpio_pin_expression(config[CONF_DIO0_PIN])
    cg.add(var.set_dio0_pin(dio0_pin))

    if CONF_DIO2_PIN in config:
        dio2_pin = await cg.gpio_pin_expression(config[CONF_DIO2_PIN])
        cg.add(var.set_dio2_pin(dio2_pin))
    
    rst_pin = await cg.gpio_pin_expression(config[CONF_RST_PIN])
    cg.add(var.set_rst_pin(rst_pin))
    
    cg.add(var.set_channel(config[CONF_CHANNEL]))
    cg.add(var.set_auto_mac_ack(config[CONF_AUTO_MAC_ACK]))
    cg.add(var.set_fast_fifo_drain(config[CONF_FAST_FIFO_DRAIN]))
    
    server = await cg.get_variable(config[CONF_WEB_SERVER_BASE_ID])
    cg.add(var.set_server_base(server))
    cg.add(var.set_server_url(config['server_url']))
    cg.add(var.set_api_key(config['api_key']))
    cg.add(var.set_capture(config['capture']))
