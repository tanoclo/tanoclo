import { useState } from 'react';
import useSWR from 'swr';
import Card from '../common/Card';
import Badge from '../common/Badge';
import { apiFetch } from '../../api/client';
import { Flame, Radio, Check, Copy, AlertCircle, Clock } from 'lucide-react';

export default function BoilerHvacSourceSettings({ homeId, t: propT }) {
  const t = propT || ((k, opts) => (typeof opts === 'object' && opts?.defaultValue ? opts.defaultValue : (typeof opts === 'string' ? opts : k)));
  const url = `/api/v2/homes/${homeId}/hvac-source`;
  const { data, error, mutate } = useSWR(homeId ? url : null, apiFetch, { refreshInterval: 30000 });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [copiedTopic, setCopiedTopic] = useState(false);

  async function changeSource(source) {
    setSaving(true);
    setSaveError('');
    try {
      await apiFetch(url, { method: 'PUT', body: JSON.stringify({ source }) });
      await mutate();
    } catch (err) {
      setSaveError(err.message || t('settings.hvac_source_save_error', { defaultValue: 'Could not save boiler telemetry source.' }));
    } finally {
      setSaving(false);
    }
  }

  const handleCopyTopic = (topic) => {
    if (!topic) return;
    navigator.clipboard?.writeText(topic).then(() => {
      setCopiedTopic(true);
      setTimeout(() => setCopiedTopic(false), 2000);
    }).catch(() => {});
  };

  return (
    <Card style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <div style={{
            width: '36px', height: '36px', borderRadius: '8px',
            backgroundColor: 'var(--primary-glow, rgba(0, 180, 216, 0.15))',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: 'var(--primary, #00b4d8)', flexShrink: 0
          }}>
            <Flame size={20} />
          </div>
          <div>
            <h3 style={{ fontSize: '0.95rem', fontWeight: 700, margin: 0, color: 'var(--text-primary)' }}>
              {t('settings.hvac_source_title', { defaultValue: 'Boiler telemetry source' })}
            </h3>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '2px 0 0 0' }}>
              {t('settings.hvac_source_desc', { defaultValue: 'Live flame, modulation, flow/return and pressure for circuit history. Extension kits keep Device (default).' })}
            </p>
          </div>
        </div>
        {saving && (
          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
            <Clock size={12} className="spin" />
            {t('common.saving', { defaultValue: 'Saving...' })}
          </span>
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
        <label htmlFor="hvac-source" style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
          {t('settings.hvac_source_label', { defaultValue: 'Boiler telemetry source' })}
        </label>
        <select
          id="hvac-source"
          value={data?.source || 'device'}
          disabled={!data || saving}
          onChange={(event) => changeSource(event.target.value)}
          style={{
            backgroundColor: 'var(--bg-input)', border: '1px solid var(--border-color)',
            color: 'var(--text-primary)', padding: '0.5rem 0.75rem', borderRadius: 'var(--radius-sm)',
            outline: 'none', fontWeight: 600, cursor: !data || saving ? 'not-allowed' : 'pointer',
            width: '100%', boxSizing: 'border-box', fontSize: '0.875rem'
          }}
        >
          <option value="device">{t('settings.hvac_source_device', { defaultValue: 'Tado device (default)' })}</option>
          <option value="mqtt">{t('settings.hvac_source_mqtt', { defaultValue: 'External OpenTherm / eBUS (MQTT)' })}</option>
        </select>
      </div>

      {data?.source === 'mqtt' ? (
        <div style={{
          backgroundColor: 'var(--bg-tertiary, rgba(255, 255, 255, 0.03))',
          border: '1px solid var(--border-color)', borderRadius: 'var(--radius-sm, 6px)',
          padding: '0.875rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.625rem'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--primary, #00b4d8)' }}>
            <Radio size={16} />
            <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>
              {t('settings.hvac_mqtt_instructions_title', { defaultValue: 'MQTT boiler telemetry' })}
            </span>
          </div>
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            backgroundColor: 'var(--bg-input)', border: '1px solid var(--border-color)',
            borderRadius: 'var(--radius-sm)', padding: '0.4rem 0.65rem', gap: '0.5rem'
          }}>
            <code style={{ fontFamily: 'monospace', fontSize: '0.825rem', color: 'var(--primary, #00b4d8)', overflowWrap: 'anywhere' }}>
              {data.mqttTopic}
            </code>
            <button type="button" onClick={() => handleCopyTopic(data.mqttTopic)} style={{
              background: 'transparent', border: 'none',
              color: copiedTopic ? 'var(--success)' : 'var(--text-secondary)',
              cursor: 'pointer', padding: '2px', display: 'flex', alignItems: 'center', flexShrink: 0
            }}>
              {copiedTopic ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
          <code style={{ fontFamily: 'monospace', fontSize: '0.8rem', color: 'var(--text-primary)' }}>
            {'{"flow_temperature":54.5,"return_temperature":49.5,"modulation":19,"flame":true,"water_pressure":1.7}'}
          </code>
          <p style={{ margin: 0, fontSize: '0.75rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
            {t('settings.hvac_mqtt_limits', { defaultValue: 'Live fields only (no DHW target / max flow / interface module). Device HVAC live values are ignored while MQTT is selected. Silence longer than 5 minutes clears flame, modulation, flow, return, and pressure.' })}
          </p>
          {data.stale ? (
            <Badge variant="warning"><AlertCircle size={12} /> {t('settings.hvac_mqtt_stale', { defaultValue: 'No recent MQTT reading' })}</Badge>
          ) : null}
        </div>
      ) : (
        <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
          {t('settings.hvac_device_desc', { defaultValue: 'Uses OpenTherm / bus telemetry from the paired Tado extension kit or wireless receiver. MQTT boiler messages are ignored.' })}
        </p>
      )}

      {(error || saveError) && (
        <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--danger, #ef4444)' }}>{saveError || error.message}</p>
      )}
    </Card>
  );
}
