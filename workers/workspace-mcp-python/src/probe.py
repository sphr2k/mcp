from workers import WorkerEntrypoint, Response, fetch, asgi
import json, traceback
class Default(WorkerEntrypoint):
    async def fetch(self, request):
        results={}
        try:
            import os
            os.environ['WORKSPACE_MCP_STATELESS_MODE']='true'
            os.environ['MCP_ENABLE_OAUTH21']='true'
            import gmail.gmail_tools
            results['upstream_gmail_import']='OK'
        except Exception: results['upstream_gmail_import']=traceback.format_exc()
        try:
            import asyncio
            results['to_thread']=await asyncio.to_thread(lambda: 42)
        except Exception as e: results['to_thread']=repr(e)
        try:
            import js, httplib2, asyncio
            from pyodide.ffi import run_sync, to_js
            from googleapiclient.discovery import build
            from googleapiclient.errors import HttpError
            class GoogleFetchHttp:
                def request(self, uri, method='GET', body=None, headers=None, **kw):
                    opts={'method':method,'headers':headers or {}}
                    if body is not None: opts['body']=body if isinstance(body,str) else js.Uint8Array.new(to_js(list(body)))
                    r=run_sync(js.fetch(uri,to_js(opts,dict_converter=js.Object.fromEntries)))
                    content=run_sync(r.arrayBuffer()).to_bytes()
                    return httplib2.Response({'status':str(r.status),'reason':str(r.statusText)}), content
            h=GoogleFetchHttp()
            results['sync_fetch']=h.request('https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest')[0].status
            service=build('gmail','v1',http=h,cache_discovery=False)
            try:
                await asyncio.to_thread(service.users().settings().filters().list(userId='me').execute)
            except HttpError as e: results['gmail_filters_api']=e.resp.status
        except Exception: results['google_sync']=traceback.format_exc()
        try:
            from fastmcp import FastMCP
            m=FastMCP('probe')
            @m.tool
            async def ping() -> str:
                return 'pong'
            app=m.http_app(stateless_http=True)
            results['fastmcp_app']=str(type(app))
            if '/mcp' in request.url:
                return await asgi.fetch(app, request, self.env)
        except Exception: results['fastmcp_app']=traceback.format_exc()
        try:
            r=await fetch('https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest'); results['workers_fetch']=r.status
        except Exception: results['workers_fetch']=traceback.format_exc()
        try:
            import httpx
            class FetchTransport(httpx.AsyncBaseTransport):
                async def handle_async_request(self, req):
                    body=await req.aread()
                    kw=dict(method=req.method,headers=dict(req.headers))
                    if body: kw['body']=body
                    r=await fetch(str(req.url),**kw)
                    return httpx.Response(r.status,content=bytes(await r.bytes()),request=req)
            async with httpx.AsyncClient(transport=FetchTransport()) as c:
                r=await c.get('https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest'); results['httpx_fetch']=[r.status_code,r.json()['name']]
        except Exception: results['httpx_fetch']=traceback.format_exc()
        return Response(json.dumps(results),headers={'Content-Type':'application/json'})
