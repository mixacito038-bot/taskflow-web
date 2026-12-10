// 路由：basename '/admin'；未登录一律去 /login
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { getToken, getUser } from './api/client'
import Layout from './components/Layout'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import Users from './pages/Users'
import Depts from './pages/Depts'
import Devices from './pages/Devices'
import Members from './pages/Members'
import Records from './pages/Records'
import Signs from './pages/Signs'
import Ng from './pages/Ng'
import Stats from './pages/Stats'
import ExportPage from './pages/Export'
import LegacyImport from './pages/LegacyImport'
import OpLog from './pages/OpLog'
import Workdays from './pages/Workdays'

function RequireAuth({ children }) {
  if (!getToken()) return <Navigate to="/login" replace />
  // 密码被重置后必须先改密：以前直接在地址栏打开 /admin/ 就能绕过改密页
  if (getUser()?.mustChange) return <Navigate to="/login" replace />
  return children
}

/* 只给设备科 / 超级管理员的页面（账号、科室、操作日志）：护士长直接在地址栏打开也回首页 */
function RequireEquip({ children }) {
  if (!['equip', 'admin'].includes(getUser()?.role)) return <Navigate to="/" replace />
  return children
}

function RequireAdmin({ children }) {
  if (getUser()?.role !== 'admin') return <Navigate to="/" replace />
  return children
}

export default function App() {
  return (
    <BrowserRouter basename="/admin">
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<RequireAuth><Layout /></RequireAuth>}>
          <Route index element={<Dashboard />} />
          <Route path="records" element={<Records />} />
          <Route path="signs" element={<Signs />} />
          <Route path="ng" element={<Ng />} />
          <Route path="stats" element={<Stats />} />
          <Route path="export" element={<ExportPage />} />
          <Route path="depts" element={<RequireEquip><Depts /></RequireEquip>} />
          <Route path="devices" element={<Devices />} />
          <Route path="members" element={<Members />} />
          <Route path="workdays" element={<Workdays />} />
          <Route path="users" element={<RequireEquip><Users /></RequireEquip>} />
          <Route path="oplog" element={<RequireEquip><OpLog /></RequireEquip>} />
          <Route path="import-legacy" element={<RequireAdmin><LegacyImport /></RequireAdmin>} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
