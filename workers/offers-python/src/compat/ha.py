# Minimal HA port for executing unmodified FaserF coordinator in Pyodide.
import sys
import types
from datetime import datetime, timezone

def mod(name):
    m=types.ModuleType(name)
    sys.modules[name]=m
    if "." in name:
        parent, child = name.rsplit(".", 1)
        if parent in sys.modules:
            setattr(sys.modules[parent], child, m)
    return m

ha=mod("homeassistant")
ce=mod("homeassistant.config_entries")
core=mod("homeassistant.core")
helpers=mod("homeassistant.helpers")
registry=mod("homeassistant.helpers.issue_registry")
storage=mod("homeassistant.helpers.storage")
update=mod("homeassistant.helpers.update_coordinator")
util=mod("homeassistant.util")
dt=mod("homeassistant.util.dt")

class ConfigEntry:
    def __init__(self,data,options=None,entry_id="fake-edeka",title="EDEKA Bonn"):
        self.data,self.options,self.entry_id,self.title=data,options or {},entry_id,title
        self.state="loaded"
ce.ConfigEntry=ConfigEntry
class ConfigEntryState:
    LOADED="loaded"
ce.ConfigEntryState=ConfigEntryState

def callback(f): return f
core.callback=callback
class HomeAssistant:
    def __init__(self):
        self.data={}
        self.config_entries=ConfigEntries()
    async def async_add_executor_job(self, func, *args):
        return func(*args) # JSPI stack switching handles awaited fetch inside sync client
    def add_job(self,f,*args):f(*args)
core.HomeAssistant=HomeAssistant
class ConfigEntries:
    def __init__(self):
        self.by_domain={}
    def async_update_entry(self,entry, data):
        entry.data=data
    def async_entries(self,domain):
        return self.by_domain.get(domain,[])

class Coordinator:
    @classmethod
    def __class_getitem__(cls,item):return cls
    def __init__(self,hass,logger,**kwargs):
        self.hass=hass
        self.data=None
        self.update_interval=kwargs.get("update_interval")
        self.name=kwargs.get("name")
        self.config_entry=kwargs.get("config_entry")
update.DataUpdateCoordinator=Coordinator
class UpdateFailed(RuntimeError):pass
update.UpdateFailed=UpdateFailed

class Store:
    @classmethod
    def __class_getitem__(cls, item):
        return cls
    def __init__(self,hass,version,key):
        self.hass,self.key=hass,key
    async def async_load(self):
        return self.hass.data.get("_storage",{}).get(self.key)
    async def async_save(self,data):
        self.hass.data.setdefault("_storage",{})[self.key]=data
    async def async_remove(self):
        self.hass.data.setdefault("_storage",{}).pop(self.key,None)
storage.Store=Store
class IssueSeverity:
    WARNING="warning"
    ERROR="error"
registry.IssueSeverity=IssueSeverity
registry.async_create_issue=lambda *a,**kw:None
registry.async_delete_issue=lambda *a,**kw:None

dt.now=lambda:datetime.now(timezone.utc)
dt.parse_datetime=datetime.fromisoformat
