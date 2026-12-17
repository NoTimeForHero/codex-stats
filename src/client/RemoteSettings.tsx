import { useState } from 'react';
import type { RemoteConfig } from '../shared/types';
import { api, type Config, type Status } from './api';
import { dateTime, exact } from './format';
import { Panel, ErrorBox } from './ui';

export function RemoteSettings({config,status,refresh,sync}:{
  config:Config;status:Status|null;refresh:()=>Promise<void>;sync:()=>Promise<void>;
}){
  const [values,set]=useState({...config.remote,key:''});
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const current=status?.remote;
  const dirty=!!values.key||Object.entries(config.remote).some(([k,v])=>values[k as keyof typeof values]!==v);
  async function submit(check:boolean){
    setBusy(true);setError('');setNotice('');
    try{
      if(check)await api('remote/check',values);
      else{
        const saved=await api<RemoteConfig>('remote/settings',values);
        set({...saved,key:''});
        await refresh();
      }
      setNotice(check?'Соединение установлено. Сертификат и ключ проверены.':'Настройки сохранены.');
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  return <form className="settings-form" onChange={()=>{setNotice('');setError('');}} onSubmit={e=>{e.preventDefault();void submit(false);}}>
    <Panel title="Удалённый сервер" subtitle="Обмен с домашним сервером по HTTPS каждую минуту.">
      <label className="checkbox-field"><input type="checkbox" checked={values.enabled} onChange={e=>set({...values,enabled:e.target.checked})}/>Включить синхронизацию с удалённым сервером</label>
      <p className="fine-print remote-help">Всем устройствам с общим ключом будут видны расходы, названия чатов, проекты и рабочие пути. Тексты переписки, журналы и данные входа Codex остаются на компьютере.</p>
      <div className="remote-address">
        <label className="form-field">Адрес сервера<input required={values.enabled} placeholder="192.168.1.100" spellCheck={false} value={values.host} onChange={e=>set({...values,host:e.target.value})}/></label>
        <label className="form-field">Порт<input type="number" min={1} max={65535} value={values.port||''} onChange={e=>set({...values,port:Number(e.target.value)})}/></label>
      </div>
      <label className="form-field">Отпечаток сертификата SHA-256<input required={values.enabled} spellCheck={false} value={values.fingerprint} onChange={e=>set({...values,fingerprint:e.target.value})}/><small>Скопируйте отпечаток, который сервер показал при первом запуске с параметром -init.</small></label>
      <label className="form-field">Общий ключ доступа<input type="password" autoComplete="new-password" placeholder={config.remote.hasKey?'Ключ сохранён. Оставьте поле пустым, чтобы сохранить его':'Содержимое файла access.key'} value={values.key} onChange={e=>set({...values,key:e.target.value})}/></label>
      <label className="form-field">Имя устройства<input maxLength={64} required value={values.name} onChange={e=>set({...values,name:e.target.value})}/></label>
      <div className="remote-actions">
        <button className="button primary" disabled={busy}>Сохранить</button>
        <button type="button" className="button" disabled={busy} onClick={()=>void submit(true)}>Проверить соединение</button>
      </div>
    </Panel>
    {error?<ErrorBox message={error}/>:notice&&<div className="notice success" role="status">{notice}</div>}
    {current?.enabled&&<Panel title="Синхронизация" actions={<span className={'source-state '+(current.error?'unavailable':'available')}><i/>{current.busy?'Обмен данными…':current.error?'Ошибка обмена':current.lastSync?'Сервер доступен':'Ожидание обмена'}</span>}>
      <dl className="diagnostics-grid">
        <div><dt>Последний успешный обмен</dt><dd>{current.lastSync?dateTime(current.lastSync,config.settings.timezone):'Ещё не было'}</dd></div>
        <div><dt>Ожидают отправки</dt><dd>{exact(current.pending)}</dd></div>
        <div><dt>Известно устройств</dt><dd>{current.devices.length}</dd></div>
      </dl>
      {current.error&&<ErrorBox message={current.error}/>}
      <button type="button" className="button" disabled={dirty||busy||current.busy||status?.running} onClick={()=>void sync()}>Синхронизировать сейчас</button>
    </Panel>}
  </form>;
}
