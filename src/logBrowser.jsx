import Button from 'react-bootstrap/Button';
import Table from 'react-bootstrap/Table';
import Modal from 'react-bootstrap/Modal';
import React from 'react'

import basePage from './basePage.jsx';
import Section from './components/ui/Section.jsx';
import StatusDot from './components/ui/StatusDot.jsx';
import Pager, { PAGE_SIZE, clampPage, pageSlice } from './components/ui/Pager.jsx';
import { cameraState, enabledState, fcLoggingState, fcLoggingText, logConversionState } from './components/ui/status.js';
import { formatKB } from './components/ui/format.js';

const IMAGE_FILE = /\.(jpe?g|png|gif)$/i;
const VIEW_KEY = 'logsView';
const VIEWS = [['tlog', 'Tlog'], ['bin', 'Bin'], ['kmz', 'KMZ'], ['terminal', 'Terminal'], ['media', 'Media'], ['server', 'Server log']];
const LOGS_CHANGED_DEBOUNCE_MS = 500;
const LOGGING_OFF = { enabled: false, recording: false };

class LoggerPage extends basePage {
  constructor (props, useSocketIO = true) {
    super(props, useSocketIO)
    this.state = {
      ...this.state,
      TlogFiles: [],
      BinlogFiles: [],
      KMZlogFiles: [],
      MediaFiles: [],
      terminalLogFiles: [],
      terminalLogsEnabled: true,
      diskSpaceStatus: "",
      conversionLogStatus: '',
      videoStreamStatus: '',
      doLogConversion: true,
      fcLogging: { tlog: LOGGING_OFF, bin: LOGGING_OFF },
      viewerKey: null,
      view: LoggerPage.storedView(),
      pages: { tlog: 0, bin: 0, kmz: 0, terminal: 0, media: 0 }
    }
    this.pendingTypes = new Set()
    this.logsChangedTimer = null

    //Socket.io client for reading update values
    this.socket.on('LogConversionStatus', function (msg) {
      this.setState({ conversionLogStatus: msg })
    }.bind(this))
    this.socket.on('VideoStreamStatus', function (msg) {
    this.setState({ videoStreamStatus: msg })
    }.bind(this))
    this.socket.on('logs:changed', function (msg) {
      this.queueLogsRefresh(msg && msg.type)
    }.bind(this))
    this.socket.on('reconnect', function () {
      //refresh state
      this.componentDidMount()
    }.bind(this))
  }


  static storedView () {
    try {
      const view = localStorage.getItem(VIEW_KEY);
      if (VIEWS.some(([id]) => id === view)) return view;
    } catch (e) { /* storage unavailable */ }
    return 'tlog';
  }

  handleDoLogConversion = () => {
    //user clicked enable/disable log conversion
    fetch('/api/logconversion', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.state.token}`
        },
        body: JSON.stringify({
            doLogConversion: !this.state.doLogConversion,
        })
      }).then(response => response.json()).then(state => { this.setState(state) });
  }
  // type: 'tlog' or 'bin'
  handleFCLogging = (type) => {
    fetch('/api/fclogging', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.state.token}`
        },
        body: JSON.stringify({ [type]: !this.state.fcLogging[type].enabled })
      }).then(response => response.json()).then(this.setFCLogging);
  }

  setFCLogging = (status) => {
    this.setState({ fcLogging: { tlog: status.tlog || LOGGING_OFF, bin: status.bin || LOGGING_OFF } });
  }

  componentDidMount() {
    this.loadLogFiles().then(() => this.loadDone());
    this.loadFCLogging();
    this.loadTerminalLogs();
    fetch(`/api/diskinfo`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state) });
    fetch(`/api/logconversioninfo`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state); this.loadDone() })
  }

  loadLogFiles() {
    return fetch(`/api/logfiles`, {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(state => { this.setState(state) });
  }

  loadFCLogging() {
    return fetch('/api/fclogging', {headers: {Authorization: `Bearer ${this.state.token}`}}).then(response => response.json()).then(this.setFCLogging);
  }

  queueLogsRefresh(type) {
    if (!type) return;
    this.pendingTypes.add(type);
    clearTimeout(this.logsChangedTimer);
    this.logsChangedTimer = setTimeout(this.flushLogsRefresh, LOGS_CHANGED_DEBOUNCE_MS);
  }

  flushLogsRefresh = () => {
    const types = this.pendingTypes;
    this.pendingTypes = new Set();
    this.logsChangedTimer = null;
    if ([...types].some(type => type !== 'terminal')) this.loadLogFiles();
    if (types.has('telemetry') || types.has('bin')) this.loadFCLogging();
    if (types.has('terminal')) this.loadTerminalLogs();
  }

  componentWillUnmount() {
    clearTimeout(this.logsChangedTimer);
    document.removeEventListener('keydown', this.handleViewerKey);
    super.componentWillUnmount();
  }

  componentDidUpdate(prevProps, prevState) {
    const wasOpen = prevState.viewerKey !== null;
    const isOpen = this.state.viewerKey !== null;
    if (isOpen && !wasOpen) document.addEventListener('keydown', this.handleViewerKey);
    if (!isOpen && wasOpen) document.removeEventListener('keydown', this.handleViewerKey);
    if (isOpen && this.viewerIndex() === -1) this.closeViewer();
  }

  newestFirst(files) {
    return [...files].sort((a, b) => b.mtime - a.mtime);
  }

  sortedMedia() {
    return this.newestFirst(this.state.MediaFiles);
  }

  viewerImages() {
    return this.sortedMedia().filter(log => IMAGE_FILE.test(log.key));
  }

  viewerIndex() {
    return this.viewerImages().findIndex(log => log.key === this.state.viewerKey);
  }

  openViewer = (event, key) => {
    event.preventDefault();
    this.setState({ viewerKey: key });
  }

  closeViewer = () => {
    this.setState({ viewerKey: null });
  }

  // Keeps the media table on the page holding the viewed item
  stepViewer = (step) => {
    const images = this.viewerImages();
    const target = images[this.viewerIndex() + step];
    if (!target) return;
    const row = this.sortedMedia().findIndex(log => log.key === target.key);
    this.setState(state => ({ viewerKey: target.key, pages: { ...state.pages, media: Math.floor(row / PAGE_SIZE) } }));
  }

  handleViewerKey = (event) => {
    if (event.key === 'ArrowLeft') this.stepViewer(-1);
    else if (event.key === 'ArrowRight') this.stepViewer(1);
    else if (event.key === 'Escape') this.closeViewer();
  }

  loadTerminalLogs() {
    return fetch('/api/terminal/logs', { headers: { Authorization: `Bearer ${this.state.token}` } })
      .then(response => response.json().catch(() => ({})).then(data => {
        if (!response.ok) {
          throw new Error(data.error || response.statusText);
        }
        this.setState({ terminalLogFiles: data.files, terminalLogsEnabled: data.enabled });
      }))
      .catch(error => {
        this.setState({ error: "Error loading terminal logs: " + error.message });
      });
  }

  handleTerminalLogsEnabled = () => {
    const enabled = !this.state.terminalLogsEnabled;
    this.postTerminalLogs('/api/terminal/logs/enabled', { enabled }, 'Error changing terminal logging: ');
  }

  clearTerminalLogs = () => {
    this.postTerminalLogs('/api/terminal/logs/clear', {}, 'Error deleting terminal logs: ', (result) => {
      this.setState({ infoMessage: this.clearResultMessage(result) });
    });
  }

  postTerminalLogs(url, payload, errorPrefix, onSuccess) {
    this.setState({ waiting: true }, () => {
      fetch(url, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.state.token}`
        },
        body: JSON.stringify(payload)
      }).then(response => response.json().catch(() => ({})).then(data => {
          if (!response.ok || data.error) {
            throw new Error(data.error || response.statusText);
          }
          return data;
        }))
        .then(result => {
          if (onSuccess) onSuccess(result);
          return this.loadTerminalLogs();
        })
        .catch(error => {
          this.setState({ error: errorPrefix + error.message });
        })
        .then(() => this.setState({ waiting: false }));
    });
  }

  // The download needs the token header, so a plain link cannot be used
  downloadTerminalLog = (event, name) => {
    event.preventDefault();
    fetch('/api/terminal/logs/' + encodeURIComponent(name), { headers: { Authorization: `Bearer ${this.state.token}` } })
      .then(response => {
        if (!response.ok) {
          return response.json().catch(() => ({})).then(data => { throw new Error(data.error || response.statusText); });
        }
        return response.blob();
      })
      .then(blob => {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      })
      .catch(error => {
        this.setState({ error: "Error downloading terminal log: " + error.message });
      });
  }

  getlogs = () => {
    fetch('/api/logfile', {
      method: 'GET',
      headers: {
      'Authorization': `Bearer ${this.state.token}`
      }
    })
    .then(response => response.blob())
    .then(blob => {
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;
      a.download = 'rpanion.log';
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    });
  }

  renderTitle() {
    return "Logs & Media";
  }

  setPage(list, page) {
    this.setState(state => ({ pages: { ...state.pages, [list]: page } }));
  }

  // One page of a file table with its pager
  renderFiles(list, tableId, files, renderName) {
    const page = clampPage(this.state.pages[list], files.length);
    return (
      <>
        <div className="table-responsive">
          <Table id={tableId} striped size="sm" className="file-table">
            <thead>
              <tr><th>File Name</th><th className="file-size">Size</th><th className="file-date">Modified</th></tr>
            </thead>
            <tbody>
              {files.length === 0 && <tr><td colSpan={3} className="text-body-secondary">No files</td></tr>}
              {pageSlice(files, page).map(log => (
                <tr key={log.key || log.name}>
                  <td className="file-name">{renderName(log)}</td>
                  <td className="file-size">{formatKB(log.size)}</td>
                  <td className="file-date">{log.modified}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
        <Pager page={page} total={files.length} onPage={(p) => this.setPage(list, p)} />
      </>
    );
  }

  renderLogFiles(list, tableId, files, folder) {
    return this.renderFiles(list, tableId, this.newestFirst(files), log => (
      <a href={window.location.origin + "/logdownload/" + folder + "/" + log.key} download={log.name}>{log.key}</a>
    ));
  }

  renderTerminalLogFiles() {
    return this.renderFiles('terminal', 'Terminallogfile', this.state.terminalLogFiles || [], log => (
      <a href="#" onClick={(event) => this.downloadTerminalLog(event, log.name)}>{log.name}</a>
    ));
  }

  renderMediaFiles() {
    return this.renderFiles('media', 'Mediafile', this.sortedMedia(), log => {
      const isImage = IMAGE_FILE.test(log.key);
      return <a href={window.location.origin + "/media/" + log.key} download={log.name} onClick={isImage ? (event) => this.openViewer(event, log.key) : undefined}>{log.key}</a>;
    });
  }

  clearResultMessage(result) {
    const parts = [`Deleted ${result.deleted || 0} files`];
    if (result.skipped > 0) {
      parts.push(`${result.skipped} files in use were kept`);
    }
    return parts.join('. ');
  }

  clearLogs = (event) => {
    //this.setState((state) => ({ value: state.value + 1}));
    const id = event.target.id;
    this.setState({ waiting: true }, () => {
      fetch('/api/deletelogfiles', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.state.token}`
        },
        body: JSON.stringify({
          logtype: id,
        })
      }).then(response => response.json().catch(() => ({})).then(data => {
          if (!response.ok || data.error) {
            throw new Error(data.error || response.statusText);
          }
          return data;
        }))
        .then(result => {
          this.componentDidMount();
          this.setState({ waiting: false, infoMessage: this.clearResultMessage(result) });
        })
        .catch(error => {
          this.componentDidMount();
          this.setState({ waiting: false, error: "Error deleting logfiles: " + error.message });
        });
    });
    event.preventDefault();
  }

  renderViewer() {
    const images = this.viewerImages();
    const index = this.viewerIndex();
    const current = index >= 0 ? images[index] : null;
    return (
      <Modal show={current !== null} onHide={this.closeViewer} size="lg" centered>
        <Modal.Header closeButton>
          <Modal.Title>{current ? current.name : ''}</Modal.Title>
        </Modal.Header>
        <Modal.Body className="media-viewer-body">
          {current && <img id="mediaViewerImage" src={"/media/" + current.key} alt={current.name} />}
        </Modal.Body>
        <Modal.Footer>
          <Button id="mediaViewerPrev" variant="secondary" disabled={index <= 0} onClick={() => this.stepViewer(-1)}>Previous</Button>
          <Button id="mediaViewerNext" variant="secondary" disabled={index < 0 || index >= images.length - 1} onClick={() => this.stepViewer(1)}>Next</Button>
          {current && <a id="mediaViewerDownload" className="btn btn-primary" href={"/media/" + current.key} download={current.name}>Download</a>}
        </Modal.Footer>
      </Modal>
    );
  }

  setView(view) {
    this.setState({ view });
    try { localStorage.setItem(VIEW_KEY, view); } catch (e) { /* storage unavailable */ }
  }

  viewCount(id) {
    const lists = {
      tlog: this.state.TlogFiles,
      bin: this.state.BinlogFiles,
      kmz: this.state.KMZlogFiles,
      terminal: this.state.terminalLogFiles,
      media: this.state.MediaFiles
    };
    return lists[id] ? ` (${lists[id].length})` : '';
  }

  renderSwitcher() {
    return (
      <div className="view-switch" role="group" aria-label="Log view">
        {VIEWS.map(([id, label]) => (
          <Button
            key={id}
            id={'view-' + id}
            variant={this.state.view === id ? 'primary' : 'outline-primary'}
            active={this.state.view === id}
            aria-pressed={this.state.view === id}
            onClick={() => this.setView(id)}
          >{label + this.viewCount(id)}</Button>
        ))}
      </div>
    );
  }

  renderView() {
    const conversion = this.state.conversionLogStatus;
    const videoStatus = this.state.videoStreamStatus;
    const fcLogging = (type) => {
      const { enabled, recording } = this.state.fcLogging[type];
      return (
        <>
          <StatusDot state={fcLoggingState(enabled, recording)}>{fcLoggingText(enabled, recording)}</StatusDot>
          <Button id='fclogging' onClick={() => this.handleFCLogging(type)}>{enabled ? 'Disable' : 'Enable'}</Button>
        </>
      );
    };
    switch (this.state.view) {
      case 'bin':
        return (
          <Section title="Bin logs" actions={<>{fcLogging('bin')}<Button id='binlog' variant="danger" onClick={this.clearLogs}>Clear inactive logs</Button></>}>
            {this.renderLogFiles('bin', 'Binlogfile', this.state.BinlogFiles, "bin")}
          </Section>
        );
      case 'kmz':
        return (
          <Section
            title="KMZ files"
            actions={
              <>
                <StatusDot state={logConversionState(conversion)}>{conversion || 'Disabled'}</StatusDot>
                <Button onClick={this.handleDoLogConversion}>{this.state.doLogConversion === true ? 'Disable' : 'Enable'}</Button>
                <Button id='kmzlog' variant="danger" onClick={this.clearLogs}>Clear KMZ files</Button>
              </>
            }
          >
            {this.renderLogFiles('kmz', 'KMZlogfile', this.state.KMZlogFiles, "kmz")}
          </Section>
        );
      case 'terminal':
        return (
          <Section
            title="Terminal logs"
            actions={
              <>
                <StatusDot state={enabledState(this.state.terminalLogsEnabled === true)}>{this.state.terminalLogsEnabled === true ? 'Enabled' : 'Disabled'}</StatusDot>
                <Button onClick={this.handleTerminalLogsEnabled}>{this.state.terminalLogsEnabled === true ? 'Disable' : 'Enable'}</Button>
                <Button id='terminallog' variant="danger" onClick={this.clearTerminalLogs}>Clear inactive logs</Button>
              </>
            }
          >
            {this.renderTerminalLogFiles()}
          </Section>
        );
      case 'media':
        return (
          <Section
            title="Photo and video"
            actions={
              <>
                <StatusDot state={cameraState(videoStatus)}>{videoStatus || 'Camera is inactive'}</StatusDot>
                <Button id='media' variant="danger" onClick={this.clearLogs}>Delete all media</Button>
              </>
            }
          >
            {this.renderMediaFiles()}
          </Section>
        );
      case 'server':
        return (
          <Section title="Rpanion-server log">
            <Button id="serverlog" size="sm" onClick={this.getlogs}>Download</Button>
          </Section>
        );
      default:
        return (
          <Section title="Tlog files" actions={<>{fcLogging('tlog')}<Button id='tlog' variant="danger" onClick={this.clearLogs}>Clear inactive logs</Button></>}>
            {this.renderLogFiles('tlog', 'Tlogfile', this.state.TlogFiles, "telemetry")}
          </Section>
        );
    }
  }

  renderContent() {
    return (
      <>
        <dl className="kv">
          <dt>Disk space</dt><dd>{this.state.diskSpaceStatus}</dd>
        </dl>
        {this.renderSwitcher()}
        {this.renderView()}
        {this.renderViewer()}
      </>
    );
  }
}


export default LoggerPage;
